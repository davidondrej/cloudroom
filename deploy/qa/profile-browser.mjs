// Focused #193/#206 QA. Run only from admin-staging.mjs with its disposable image,
// HTTPS proof, loopback namespace and synthetic credentials; no package downloads.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, chownSync, chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const apex = "https://bapx.in";
const elementKey = "element-6066-11e4-a52e-4f735466cecf";

async function until(check, description, timeout = 12_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(100);
  }
  throw new Error("Staging browser timed out: " + description);
}

function childDone(child) {
  return new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else { child.once("exit", resolve); child.once("error", resolve); }
  });
}

async function chromeDriver({ stage, profile, driver, user, uid, gid, signal }) {
  // Parent holds staging credential files. The browser runs as the ordinary
  // runner user, with only traverse access to the parent private directory.
  mkdirSync(profile, { mode: 0o700 });
  chownSync(stage, 0, gid);
  chmodSync(stage, 0o710);
  chownSync(profile, uid, gid);
  const env = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: profile, XDG_CONFIG_HOME: profile, LANG: "C.UTF-8" };
  const args = ["-u", user, "--preserve-environment", "--", driver, "--port=0", "--allowed-ips=127.0.0.1"];
  const child = spawn("/usr/sbin/runuser", args, { env, stdio: ["ignore", "pipe", "pipe"], signal });
  let buffer = "", port, failed = false;
  const output = chunk => {
    buffer = (buffer + chunk.toString()).slice(-4096);
    const match = /ChromeDriver was started successfully on port ([1-9][0-9]*)/.exec(buffer);
    if (match) port = Number(match[1]);
  };
  child.stdout.on("data", output);
  child.stderr.on("data", output);
  child.once("error", () => { failed = true; });
  child.once("exit", () => { failed = true; });
  try {
    await until(() => {
      if (failed) throw new Error("Disposable ChromeDriver exited during startup");
      return Boolean(port);
    }, "ChromeDriver ready", 15_000);
    return { child, port };
  } catch (error) {
    child.kill("SIGTERM");
    await Promise.race([childDone(child), delay(2000)]);
    child.kill("SIGKILL");
    throw error;
  }
}

export async function verifyProfileBrowser({ stage, port, certificateKey, proof, revision, operator, hosts, signal }) {
  if (process.getuid?.() !== 0) throw new Error("Staging browser requires the root-owned isolated service fixture");
  const user = process.env.SUDO_USER;
  const uid = Number(process.env.SUDO_UID);
  const gid = Number(process.env.SUDO_GID);
  if (!user || user === "root" || !Number.isSafeInteger(uid) || uid <= 0 || !Number.isSafeInteger(gid) || gid <= 0) {
    throw new Error("Run profile staging QA through sudo from an unprivileged user");
  }
  if (Number(execFileSync("/usr/bin/id", ["-u", user], { encoding: "utf8" }).trim()) !== uid ||
      Number(execFileSync("/usr/bin/id", ["-g", user], { encoding: "utf8" }).trim()) !== gid) {
    throw new Error("The browser runner identity does not match sudo identity");
  }
  const chrome = process.env.BAPX_ADMIN_QA_CHROME;
  const driver = process.env.BAPX_ADMIN_QA_CHROMEDRIVER;
  if (!chrome?.startsWith("/") || !driver?.startsWith("/")) throw new Error("Use the runner-installed absolute Chrome and ChromeDriver paths");
  const routes = hosts.map(host => "MAP " + host + " 127.0.0.1:" + port);
  routes.push("MAP * ~NOTFOUND");
  const password = readFileSync(join(stage, "operator"), "utf8").trim();

  for (const [width, height] of [[1440, 1000], [390, 844]]) {
    const profile = join(stage, "profile-chrome-" + width);
    const started = await chromeDriver({ stage, profile, driver, user, uid, gid, signal });
    let session;
    async function call(method, path, body, scoped = true) {
      const prefix = scoped ? "/session/" + session : "";
      const response = await fetch("http://127.0.0.1:" + started.port + prefix + path, {
        method, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
        redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      });
      const payload = await response.json();
      if (!response.ok || payload.value?.error) throw new Error("ChromeDriver failed " + method + " " + path + " (HTTP " + response.status + ")");
      return payload.value;
    }
    async function js(script, ...args) { return call("POST", "/execute/sync", { script, args }); }
    async function ajax(path, data) {
      return call("POST", "/execute/async", { script: `
        const [path, data, done] = arguments;
        const options = {cache: "no-store", redirect: "error"};
        if (data !== null) { options.method = "POST"; options.headers = {"Content-Type":"application/json"}; options.body = JSON.stringify(data); }
        fetch(path, options).then(async response => done({
          status: response.status, body: response.status === 204 ? null : await response.json(),
          proof: response.headers.get("x-bapx-admin-staging"), origin: location.origin
        })).catch(() => done({status: 0}));
      `, args: [path, data ?? null] });
    }
    async function api(path, expected, data) {
      const result = await ajax(path, data);
      assert.equal(result.proof, proof, "Staging proof for " + path);
      assert.equal(result.origin, apex, "Staging origin for " + path);
      assert.equal(result.status, expected, path);
      return result.body;
    }
    async function goto(path) {
      if (!path.startsWith("/") || path.startsWith("//")) throw new Error("QA navigation must be apex-relative");
      await call("POST", "/url", { url: apex + path });
    }
    async function waitText(id, value) {
      await until(() => js("return document.getElementById(arguments[0])?.textContent.trim() === arguments[1]", id, value), id);
    }
    async function fill(id, value) {
      // Use the real DOM input event, including supplementary Unicode values
      // that some WebDriver send-keys implementations reject.
      assert.ok(await js(`
        const field=document.getElementById(arguments[0]); if(!field || field.disabled || !field.checkVisibility()) return false;
        field.value=arguments[1]; field.dispatchEvent(new Event("input", {bubbles:true})); return true;
      `, id, value), "Visible editable synthetic input " + id);
    }
    async function click(selector) {
      const entry = await call("POST", "/element", { using: "css selector", value: selector });
      await call("POST", "/element/" + entry[elementKey] + "/click", {});
    }
    async function signIn(email, secret) {
      await goto("/sign-in/");
      await until(() => js("return document.querySelector('#account-form')?.checkVisibility() && !document.querySelector('#account-form button').disabled"), "sign in ready");
      await fill("identifier", email);
      await fill("password", secret);
      await click("#account-form button");
      await waitText("account-identifier", email);
    }
    async function signOut() { await api("/api/auth/sign-out", 204, {}); }
    const id = randomBytes(5).toString("hex");
    const memberA = "profile-qa-a-" + id + "@example.test";
    const memberB = "profile-qa-b-" + id + "@example.test";
    const memberPassword = randomBytes(24).toString("hex");
    async function register(invite, email) {
      assert.match(invite, /^[a-f0-9]{64}$/);
      await goto("/signup/#invite=" + invite);
      await until(() => js("return document.querySelector('#account-form')?.checkVisibility() && !document.querySelector('#account-form button').disabled"), "invite form ready");
      await fill("password", memberPassword);
      await fill("confirm-password", memberPassword);
      await click("#account-form button");
      await waitText("account-identifier", email);
      await until(() => js("return document.querySelector('#business-profile-form')?.checkVisibility()"), "private profile ready");
    }
    async function cdp(cmd, params) { return call("POST", "/goog/cdp/execute", { cmd, params }); }

    try {
      const created = await call("POST", "/session", { capabilities: { alwaysMatch: {
        browserName: "chrome",
        pageLoadStrategy: "normal",
        "goog:chromeOptions": { binary: chrome, args: [
          "--headless=new", "--disable-background-networking", "--disable-component-update", "--disable-sync",
          "--no-first-run", "--no-default-browser-check", "--no-proxy-server", "--disable-dev-shm-usage",
          "--user-data-dir=" + join(profile, "browser"), "--host-resolver-rules=" + routes.join(", "),
          "--ignore-certificate-errors-spki-list=" + certificateKey,
        ] },
      } } }, false);
      session = created.sessionId;
      if (!session) throw new Error("ChromeDriver did not create a disposable session");
      await call("POST", "/timeouts", { implicit: 0, pageLoad: 15_000, script: 15_000 });
      await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
      await goto("/healthz");
      const stageProof = await ajax("/healthz");
      assert.equal(stageProof.status, 200);
      assert.equal(stageProof.proof, proof);
      assert.equal(stageProof.origin, apex);
      assert.equal(stageProof.body.revision, revision);
      assert.deepEqual(await js("return [innerWidth,innerHeight]"), [width, height]);
      // #241: verify the actual planned public pricing copy before any account
      // fixture activity. Only GET/navigation on the isolated image; no mail,
      // billing, signup or provider request is made by these checks.
      const planCopy = [
        ["Smart", "₹500/month", "1 website · 3 people", "5 GB shared workspace", "1 claimable 500 MB mailbox (0.5 GB total mail storage)"],
        ["Pro", "₹2,000/month", "10 websites · 5 people", "25 GB shared workspace, including 5 GB bonus", "10 claimable 500 MB mailboxes (5 GB total mail storage)"],
        ["Max", "₹5,000/month", "25 websites · 10 people", "62.5 GB shared workspace, including a 25% bonus", "25 claimable 500 MB mailboxes (12.5 GB total mail storage)"],
      ];
      const eligibility = [
        "One claimable 500 MB mailbox per eligible paid hosted website with a unique verified custom domain",
        "Aliases or additional domains on the same website do not create another included mailbox",
        "Mail storage is separate from shared workspace storage",
      ];
      const obsoleteMail = /Included mailbox allowance pending|\b(?:\d+|one) (?:business )?mailbox(?:es)? with (?:1|one)\s*GB\b|1 planned 1 GB business mailbox|5 planned 1 GB business mailboxes|Each additional mailbox costs ₹100\/month/i;
      const visibleCopy = () => js("return document.body.innerText.replace(/\\s+/g,' ')");
      async function assertVisibleCopy(markers) {
        const text = await visibleCopy();
        for (const marker of markers) assert.ok(text.includes(marker), "Missing visible planned copy: " + marker);
        assert.doesNotMatch(text, obsoleteMail);
      }

      await goto("/");
      await until(() => js("return document.querySelector('[data-price-route=all]')?.checkVisibility()"), "homepage plan preview");
      const homeCards = await js("return [...document.querySelectorAll('[data-price-route=all] > div')].map(x=>({text:x.innerText.replace(/\\s+/g,' '),visible:x.checkVisibility()}))");
      assert.equal(homeCards.length, 3);
      for (const [i, [name, amount, , , mail]] of planCopy.entries()) {
        for (const marker of ["bapX " + name, amount, "Coming soon", "up to " + mail])
          assert.ok(homeCards[i].visible && homeCards[i].text.includes(marker), "Homepage " + marker);
      }
      await assertVisibleCopy([...eligibility, "Paid checkout is not open"]);

      await goto("/pricing/");
      const pricingCards = await js(`return [...document.querySelectorAll('.download-grid article.download-card')].map(x=>({
        heading:x.querySelector('h2')?.innerText.trim(), text:x.innerText.replace(/\\s+/g,' '), visible:x.checkVisibility(),
        fits:x.scrollWidth<=x.clientWidth+1 && x.getBoundingClientRect().left>=-1 && x.getBoundingClientRect().right<=innerWidth+1
      }))`);
      assert.deepEqual(pricingCards.map(x=>x.heading), planCopy.map(x=>x[0]));
      for (const [i, [name, amount, sites, storage, mail]] of planCopy.entries()) {
        for (const marker of [amount, sites, storage, "Coming soon", "Up to " + mail])
          assert.ok(pricingCards[i].visible && pricingCards[i].fits && pricingCards[i].text.includes(marker), "Pricing " + name + ": " + marker);
      }
      assert.equal(await js("return getComputedStyle(document.querySelector('.download-grid')).gridTemplateColumns.split(' ').length"), width === 390 ? 1 : 3);
      await assertVisibleCopy([...eligibility, "5 February 2027 (IST)", "Paid checkout is not open yet", "There is no free bapX hosting plan or trial",
        "Additional shared workspace storage costs ₹39/month per GB",
        "Each additional 1 GB mailbox costs ₹49/month and has its own login",
        "Each extra GB added to an existing mailbox costs ₹49/month",
        "Hosted-site email remains planned", "Use your own authorized, supported agent plan or API key",
        "Rendering and compute allowances remain pending before paid checkout opens"]);

      const docsOrigin = "https://docs.bapx.in";
      await call("POST", "/url", {url: docsOrigin + "/healthz"});
      const docsProof = await ajax("/healthz");
      assert.equal(docsProof.status, 200); assert.equal(docsProof.proof, proof);
      assert.equal(docsProof.origin, docsOrigin); assert.equal(docsProof.body.revision, revision);
      await call("POST", "/url", {url: docsOrigin + "/cloud-hosting/"});
      const guideRows = await js(`
        const table=[...document.querySelectorAll('table')].find(t=>t.innerText.includes('Included business mailboxes'));
        return table?.checkVisibility() ? [...table.querySelectorAll('tbody tr')].map(r=>[...r.cells].map(c=>c.innerText.trim().replace(/\\s+/g,' '))) : null;
      `);
      assert.deepEqual(guideRows, [
        ["Smart", "₹500", "1", "3", "5 GB", "Up to 1 × 500 MB (0.5 GB total)"],
        ["Pro", "₹2,000", "10", "5", "25 GB (20 GB + 5 GB bonus)", "Up to 10 × 500 MB (5 GB total)"],
        ["Max", "₹5,000", "25", "10", "62.5 GB (50 GB + 25% bonus)", "Up to 25 × 500 MB (12.5 GB total)"],
      ]);
      await assertVisibleCopy([...eligibility, "Extra shared workspace storage is ₹39 per GB per month",
        "Each additional 1 GB mailbox costs ₹49 per month and has its own login",
        "Each extra GB added to an existing mailbox costs ₹49 per month",
        "Provisioning and public send/receive are not live", "Checkout remains closed."]);
      console.log("Disposable planned pricing/home/guide browser PASS " + width + "x" + height + " revision " + revision + "; GET-only, no mail or billing activation");
      await goto("/healthz");
      await api("/api/auth/business-profile", 401);
      await api("/api/auth/business-profile", 401, {});
      assert.equal((await api("/api/auth/signup/availability", 200)).emailCodeSignup, false);

      // #206: verify the real closed signup page, then exercise only synthetic
      // responses in this disposable tab. The mock blocks every auth POST
      // except its synthetic code-request response; it never asks SMTP or
      // the real signup service for a code.
      await goto("/signup/");
      const signupClosed = () => js(`
        return document.querySelector('#signup-paused')?.checkVisibility()
          && !document.querySelector('#signup-retry').disabled
          && !document.querySelector('#open-signup-request').checkVisibility()
          && !document.querySelector('#open-signup-finish').checkVisibility()
          && !document.querySelector('#account-form').checkVisibility();
      `);
      await until(signupClosed, "real invitation-only signup");
      assert.ok(await js(`
        return document.querySelector('.launch-notice').textContent.includes('5 February 2027 (IST)')
          && document.body.textContent.includes('Creating an account does not include hosting or start billing.')
          && document.querySelector('#signup-paused a').getAttribute('href') === '/sign-in/'
          && document.querySelector('#account-status').textContent.includes('invitation');
      `));
      await js(`
        const original=window.fetch;
        window.realAvailabilityReads=0;
        window.fetch=(...args)=>{
          if(args[0]==='/api/auth/signup/availability') window.realAvailabilityReads++;
          return original(...args);
        };
      `);
      await click("#signup-retry");
      await until(async () => await signupClosed() && await js("return window.realAvailabilityReads === 1"), "real retry still closed");

      const setup = await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `
        const actualFetch=window.fetch.bind(window);
        window.signupFixture={availability:0,requests:[],blockedPosts:0};
        window.fetch=async (path, options={})=>{
          const state=window.signupFixture;
          if(path==='/api/auth/signup/availability') {
            state.availability++;
            switch(state.availability) {
              case 1:
                return await new Promise(resolve=>{window.signupLateHeaders=()=>resolve(new Response(JSON.stringify({emailCodeSignup:true}),{status:200}));});
              case 2:
                return {status:200,ok:true,json:()=>new Promise(resolve=>{window.signupLateBody=()=>resolve({emailCodeSignup:true});})};
              case 3:
                return new Response(JSON.stringify({emailCodeSignup:"true"}),{status:200});
              case 4:
                return new Response(JSON.stringify({message:"Synthetic unavailable"}),{status:503});
              default:
                return new Response(JSON.stringify({emailCodeSignup:true}),{status:200});
            }
          }
          if(typeof path==='string' && path.startsWith('/api/auth/') && (options.method||'GET')!=='GET') {
            if(path!=='/api/auth/signup/code/request') {
              state.blockedPosts++;
              throw new Error("Synthetic signup does not mutate any account");
            }
            const data=JSON.parse(options.body);
            state.requests.push(data.email);
            if(state.requests.length===1) return new Response("{}",{status:503});
            return await new Promise(resolve=>{
              window.signupReleaseCode=()=>resolve(new Response(JSON.stringify({flow:"a".repeat(32)}),{status:202}));
            });
          }
          return actualFetch(path,options);
        };
      ` });
      assert.ok(setup.identifier);
      try {
        await goto("/signup/");
        await until(() => js("return typeof window.signupLateHeaders==='function' && document.querySelector('#account-status').textContent.includes('Checking')"), "held availability headers");
        await until(async () => await signupClosed() && await js("return document.querySelector('#account-status').textContent.includes('Could not check')"), "bounded availability headers failure", 16_000);
        await js("window.signupLateHeaders()");
        assert.ok(await signupClosed());
        await click("#signup-retry");
        await until(() => js("return typeof window.signupLateBody==='function' && document.querySelector('#account-status').textContent.includes('Checking')"), "held availability body");
        await until(async () => await signupClosed() && await js("return document.querySelector('#account-status').textContent.includes('Could not check')"), "bounded availability body failure", 16_000);
        await js("window.signupLateBody()");
        assert.ok(await signupClosed());
        await click("#signup-retry");
        await until(async () => await signupClosed() && await js("return window.signupFixture.availability===3 && document.querySelector('#account-status').textContent.includes('invitation')"), "string true stays closed");
        await click("#signup-retry");
        await until(async () => await signupClosed() && await js("return window.signupFixture.availability===4 && document.querySelector('#account-status').textContent.includes('Could not check')"), "503 stays closed");
        await click("#signup-retry");
        await until(() => js(`
          return window.signupFixture.availability===5 && document.querySelector('#open-signup-request').checkVisibility()
            && !document.querySelector('#signup-paused').checkVisibility()
            && !document.querySelector('#open-signup-finish').checkVisibility();
        `), "boolean true opens only synthetic code request");
        const email = "signup-qa@example.test";
        await fill("signup-email", email);
        await click("#open-signup-request button[type=submit]");
        await until(() => js("return !document.querySelector('#signup-email').readOnly && document.querySelector('#account-status').textContent.includes('Could not start')"), "failed synthetic request unlocks field");
        await click("#open-signup-request button[type=submit]");
        await until(() => js("return typeof window.signupReleaseCode==='function' && document.querySelector('#signup-email').readOnly && document.querySelector('#account-status').textContent.includes('Requesting')"), "pending request locks destination");
        await js("document.querySelector('#signup-email').value='other@example.test'; window.signupReleaseCode()");
        await until(() => js("return document.querySelector('#open-signup-finish').checkVisibility()"), "synthetic verification step");
        assert.ok(await js(`
          return document.querySelector('#signup-destination').textContent.includes(arguments[0])
            && !document.querySelector('#signup-destination').textContent.includes('other@example.test')
            && document.querySelector('#signup-email').value===arguments[0]
            && !document.querySelector('#signup-email').readOnly;
        `, email));
        assert.deepEqual(await js("return window.signupFixture.requests"), [email,email]);
        assert.equal(await js("return window.signupFixture.blockedPosts"), 0);
        await click("#signup-change-email");
        await until(() => js("return document.querySelector('#open-signup-request').checkVisibility() && document.querySelector('#signup-destination').textContent===''"), "change email clears old destination");
      } finally {
        await cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier: setup.identifier });
      }
      console.log(`Disposable signup browser PASS ${width}x${height} revision ${revision}; real closed retry, synthetic timeout and neutral verification only`);

      await signIn(operator, password);
      await api("/api/auth/business-profile", 403);
      await api("/api/auth/business-profile", 403, {});
      const inviteA = (await api("/api/auth/invitations", 200, { email: memberA })).invite;
      const inviteB = (await api("/api/auth/invitations", 200, { email: memberB })).invite;
      await signOut();
      await register(inviteB, memberB);
      assert.equal((await api("/api/auth/business-profile", 200)).profile, null);
      await signOut();
      await register(inviteA, memberA);
      const initial = await api("/api/auth/business-profile", 200);
      assert.equal(initial.profile, null);
      const organization = "Synthetic profile A " + id;
      // Padding is valid after trimming, but would exceed the 2 KiB API
      // request limit if sent verbatim.
      await fill("organization-name", " ".repeat(2100) + organization + " ");
      await fill("business-details", " ".repeat(2100) + "First synthetic edit ");
      await js(`
        const original=window.fetch;
        window.fetch=async (...args)=>{
          const response=await original(...args);
          if(args[0]==="/api/auth/business-profile" && args[1]?.method==="POST") {
            window.fetch=original;
            await new Promise(resolve=>{window.finishProfileSave=resolve;});
          }
          return response;
        };
      `);
      await click("#business-profile-form button");
      await until(() => js("return typeof window.finishProfileSave==='function'"), "pending save gate");
      assert.ok(await js("return document.querySelector('#organization-name').disabled && document.querySelector('#business-details').disabled"));
      await js("window.finishProfileSave()");
      await waitText("profile-status", "Business profile saved.");
      const saved = await api("/api/auth/business-profile", 200);
      assert.equal(saved.revision, 1);
      assert.deepEqual(saved.profile, { organizationName: organization, businessDetails: "First synthetic edit" });
      const mutation = { accountId: initial.accountId, expectedRevision: null, organizationName: organization, businessDetails: "First synthetic edit" };
      assert.equal((await api("/api/auth/business-profile", 200, mutation)).state, "unchanged");
      await api("/api/auth/business-profile", 409, { ...mutation, businessDetails: "Stale mutation" });
      await api("/api/auth/business-profile", 409, { ...mutation, accountId: "wrong-account" });
      await api("/api/auth/business-profile", 422, { ...mutation, role: "operator" });
      const controls = await api("/api/auth/business-profile", 400, { ...mutation, businessDetails: "Design\tprinting" });
      assert.match(controls.message, /Replace tabs with spaces/);
      await fill("organization-name", "😀".repeat(100));
      await fill("business-details", "🪷".repeat(240));
      assert.ok(await js("return document.querySelector('#business-profile-form').checkValidity()"));
      await fill("organization-name", "😀".repeat(101));
      assert.equal(await js("return document.querySelector('#business-profile-form').checkValidity()"), false);

      await signOut();
      await signIn(memberA, memberPassword);
      await until(() => js("return document.querySelector('#business-details')?.value==='First synthetic edit'"), "reopened profile");
      await fill("business-details", "Ordinary unsaved edit");
      await js(`
        const original=window.fetch;
        window.fetch=async (...args)=>{
          if(args[0]==="/api/auth/session"){
            window.fetch=original;
            return new Response(JSON.stringify({message:"Synthetic session unavailable"}),{status:503});
          }
          return original(...args);
        };
        window.dispatchEvent(new Event("focus"));
      `);
      await until(() => js("return document.querySelector('#profile-retry')?.checkVisibility()"), "ordinary edit temporary-session retry");
      assert.ok(await js("return !document.querySelector('#business-profile-form').checkVisibility() && document.querySelector('#business-details').value===''"));
      await click("#profile-retry");
      await until(() => js("return document.querySelector('#profile-draft-review')?.checkVisibility()"), "ordinary unsaved draft review");
      assert.equal(await js("return document.querySelector('#business-details').value"), "First synthetic edit");
      assert.equal(await js("return document.querySelector('#profile-draft-details').textContent"), "Ordinary unsaved edit");
      await click("#profile-use-draft");
      assert.equal(await js("return document.querySelector('#business-details').value"), "Ordinary unsaved edit");
      assert.equal((await api("/api/auth/business-profile", 200)).revision, 1);
      await fill("business-details", "Second synthetic edit");
      await js(`
        const original=window.fetch;
        let saved=false;
        window.fetch=async (...args)=>{
          const response=await original(...args);
          if(args[0]==="/api/auth/business-profile" && args[1]?.method==="POST") saved=true;
          if(saved && args[0]==="/api/auth/session"){
            window.fetch=original;
            await new Promise(resolve=>{window.finishSessionRead=resolve;});
          }
          return response;
        };
      `);
      await click("#business-profile-form button");
      await until(() => js("return typeof window.finishSessionRead==='function'"), "post-save identity gate");
      await js("window.dispatchEvent(new Event('focus'))");
      await until(() => js("return document.querySelector('#account-identifier')?.textContent===arguments[0]", memberA), "fresh same-member identity");
      await js("window.finishSessionRead()");
      await until(() => js("return document.querySelector('#profile-retry')?.checkVisibility()"), "explicit recovery button");
      assert.ok(await js("return !document.querySelector('#business-profile-form').checkVisibility() && document.querySelector('#business-details').value===''"));
      await click("#profile-retry");
      await until(() => js("return document.querySelector('#business-details')?.value==='Second synthetic edit'"), "fresh saved revision");
      await fill("business-details", "Third synthetic edit");
      await click("#business-profile-form button");
      await waitText("profile-status", "Business profile saved.");
      assert.equal((await api("/api/auth/business-profile", 200)).revision, 3);

      // A genuine concurrent revision makes the visible form stale. Recovery
      // must show the latest saved profile and an explicitly restorable draft.
      const concurrent = await api("/api/auth/business-profile", 200, {
        accountId: initial.accountId, expectedRevision: 3, organizationName: organization,
        businessDetails: "Concurrent synthetic edit",
      });
      assert.equal(concurrent.revision, 4);
      await click("#business-profile-form button");
      await until(() => js("return document.querySelector('#profile-retry')?.checkVisibility()"), "conflict retry");
      assert.ok(await js("return !document.querySelector('#business-profile-form').checkVisibility() && document.querySelector('#business-details').value===''"));
      await click("#profile-retry");
      await until(() => js("return document.querySelector('#profile-draft-review')?.checkVisibility()"), "private conflict draft");
      assert.equal(await js("return document.querySelector('#business-details').value"), "Concurrent synthetic edit");
      assert.equal(await js("return document.querySelector('#profile-draft-details').textContent"), "Third synthetic edit");
      // A temporary identity read failure must scrub the visible draft without
      // discarding it from this same member's private in-memory recovery.
      await js(`
        const original=window.fetch;
        window.fetch=async (...args)=>{
          if(args[0]==="/api/auth/session"){
            window.fetch=original;
            return new Response(JSON.stringify({message:"Synthetic session unavailable"}),{status:503});
          }
          return original(...args);
        };
        window.dispatchEvent(new Event("focus"));
      `);
      await until(() => js("return document.querySelector('#profile-retry')?.checkVisibility()"), "transient session retry");
      assert.ok(await js("return !document.querySelector('#profile-draft-review').checkVisibility() && document.querySelector('#profile-draft-details').textContent===''"));
      await click("#profile-retry");
      await until(() => js("return document.querySelector('#profile-draft-review')?.checkVisibility()"), "same-member draft recovered");
      assert.equal(await js("return document.querySelector('#profile-draft-details').textContent"), "Third synthetic edit");
      await click("#profile-use-draft");
      assert.equal(await js("return document.querySelector('#business-details').value"), "Third synthetic edit");
      await click("#business-profile-form button");
      await waitText("profile-status", "Business profile saved.");
      assert.equal((await api("/api/auth/business-profile", 200)).revision, 5);

      // Commit a real write but deliberately stall delivery of its JSON body.
      // The browser deadline must unblock retry even with a non-settling reader.
      await fill("business-details", "Stored despite stalled body");
      await js(`
        const original=window.fetch;
        window.fetch=async (...args)=>{
          const response=await original(...args);
          if(args[0]==="/api/auth/business-profile" && args[1]?.method==="POST"){
            const receipt=await response.json();
            window.fetch=original;
            return {ok:response.ok,status:response.status,json:()=>new Promise(resolve=>{window.qaReleaseStalledBody=()=>resolve(receipt);})};
          }
          return response;
        };
      `);
      await click("#business-profile-form button");
      await until(() => js("return typeof window.qaReleaseStalledBody==='function'"), "stalled real POST JSON body");
      assert.ok(await js("return document.querySelector('#business-details').disabled"));
      await until(() => js("return document.querySelector('#profile-retry')?.checkVisibility()"), "bounded POST deadline recovery");
      assert.ok(await js("return !document.querySelector('#business-profile-form').checkVisibility() && document.querySelector('#business-details').value===''"));
      await click("#profile-retry");
      await until(() => js("return document.querySelector('#business-details')?.value==='Stored despite stalled body'"), "fresh committed value");
      assert.equal((await api("/api/auth/business-profile", 200)).revision, 6);
      await fill("business-details", "Final synthetic edit after timeout");
      await click("#business-profile-form button");
      await waitText("profile-status", "Business profile saved.");
      assert.equal((await api("/api/auth/business-profile", 200)).revision, 7);
      await js("window.qaReleaseStalledBody()");
      assert.equal(await js("return document.querySelector('#business-details').value"), "Final synthetic edit after timeout");

      // Hold an actual A profile GET. Switch the real session cookie to B
      // before delivering it, then verify the account auto-reloads without
      // showing A's private field in B's account.
      const intercept = await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `
        const originalFetch=window.fetch.bind(window);
        let checkingReplacement=false;
        window.fetch=async (...args)=>{
          const response=await originalFetch(...args);
          if(args[0]==="/api/auth/business-profile" && !args[1]?.method){
            await new Promise(resolve=>{window.resumeProfileRead=resolve;});
            checkingReplacement=true;
          }
          if(checkingReplacement && args[0]==="/api/auth/session"){
            checkingReplacement=false;
            await new Promise(resolve=>{window.resumeReplacementSession=resolve;});
          }
          return response;
        };
      ` });
      await goto("/account/");
      await until(() => js("return typeof window.resumeProfileRead==='function'"), "delayed profile response");
      assert.ok(await js("return document.querySelector('#organization-name').value===''"));
      await cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier: intercept.identifier });
      await api("/api/auth/sign-out", 204, {});
      await api("/api/auth/sign-in", 200, { identifier: memberB, password: memberPassword });
      await js("window.resumeProfileRead()");
      await until(() => js("return typeof window.resumeReplacementSession==='function'"), "replacement identity pending");
      assert.ok(await js("return !document.querySelector('#business-profile-form').checkVisibility() && document.querySelector('#organization-name').value==='' && document.querySelector('#business-details').value===''"));
      await js("window.resumeReplacementSession()");
      await waitText("account-identifier", memberB);
      await until(() => js("return document.querySelector('#business-profile-form')?.checkVisibility()"), "B profile visible");
      assert.ok(await js("return document.querySelector('#organization-name').value==='' && document.querySelector('#business-details').value===''"));
      const other = await api("/api/auth/business-profile", 200);
      assert.notEqual(other.accountId, initial.accountId);
      assert.equal(other.profile, null);

      // Reproduce the earlier focus privacy defect with real B/A cookies and
      // genuine delayed session responses. Manually trigger the captured poll
      // callback so the check does not depend on a 15-second wall-clock timer.
      await fill("organization-name", "Synthetic profile B " + id);
      await fill("business-details", "Separate tenant B");
      await click("#business-profile-form button");
      await waitText("profile-status", "Business profile saved.");
      const pollIntercept = await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `
        const nativeInterval=window.setInterval.bind(window);
        window.setInterval=(callback,ms,...args)=>{
          if(ms===15000){window.qaProfilePoll=callback;return 0;}
          return nativeInterval(callback,ms,...args);
        };
        const nativeFetch=window.fetch.bind(window);
        window.fetch=async (...args)=>{
          const response=await nativeFetch(...args);
          if(args[0]==="/api/auth/session" && window.qaHoldSession){
            const mode=window.qaHoldSession;window.qaHoldSession=null;
            await new Promise(resolve=>{window["qaResume"+mode]=resolve;});
            window["qaDelivered"+mode]=true;
          }
          return response;
        };
      ` });
      await goto("/account/");
      await until(() => js("return document.querySelector('#business-details')?.value==='Separate tenant B' && typeof window.qaProfilePoll==='function'"), "B profile and poll fixture");
      await js("window.qaHoldSession='Old';window.qaProfilePoll()");
      await until(() => js("return typeof window.qaResumeOld==='function'"), "old authenticated poll response");
      await api("/api/auth/sign-out", 204, {});
      await api("/api/auth/sign-in", 200, { identifier: memberA, password: memberPassword });
      await js("window.qaHoldSession='Fresh';window.dispatchEvent(new Event('focus'))");
      await until(() => js("return typeof window.qaResumeFresh==='function'"), "fresh post-switch session response");
      await js("window.qaResumeOld()");
      await until(() => js("return window.qaDeliveredOld===true"), "old poll response delivered");
      assert.ok(await call("POST", "/execute/async", { script: "const done=arguments[0];requestAnimationFrame(()=>requestAnimationFrame(()=>done(!document.querySelector('#business-profile-form').checkVisibility())));", args: [] }), "still obscured after stale poll");
      assert.equal(await js("return document.querySelector('#account-identifier').textContent"), "");
      await cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier: pollIntercept.identifier });
      await js("window.qaResumeFresh()");
      await waitText("account-identifier", memberA);
      await until(() => js("return document.querySelector('#business-details')?.value==='Final synthetic edit after timeout'"), "A reloaded with only A data");
      assert.equal((await api("/api/auth/business-profile", 200)).accountId, initial.accountId);
      await signOut();
      await api("/api/auth/business-profile", 401);
      console.log("Disposable profile browser PASS " + width + "x" + height + " revision " + revision);
    } finally {
      if (session) await call("DELETE", "", undefined).catch(() => {});
      started.child.kill("SIGTERM");
      await Promise.race([childDone(started.child), delay(2000)]);
      started.child.kill("SIGKILL");
    }
  }
}
