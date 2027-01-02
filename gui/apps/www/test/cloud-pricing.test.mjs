import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { publicPages } from "../src/pages.ts";
import { accountPages } from "../src/auth/pages.ts";

// Keep the unoffered billing claims out of both public surfaces, not just one historical phrasing.
function assertNoUnapprovedPlanClaims(source) {
  const text = source.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  const clauses = text.split(/[.!?;]+/);
  for (const clause of clauses) {
    const rendering = /\b(?:render(?:ing)?|compute)\b/i.test(clause);
    const charge = /\b(?:charges?|fees?|costs?|bill(?:ed|ing|s)?|pay(?:ment|s)?|priced?)\b/i.test(clause);
    const additional = /\b(?:separat(?:e|ely)|additional|extra)\b/i.test(clause);
    assert.ok(!(rendering && charge && additional), "Unapproved separate rendering or compute charge");
  }
  // The explicit approved negative statement is allowed, not a blanket exception
  // for the rest of the page or guide.
  const remaining = text.replace(/no separate bapX AI-credit subscription or additional generation-service subscription is required for the planned launch/gi, "");
  for (const clause of remaining.split(/[.!?;]+/)) {
    const aiCredit = /\bbapX AI[- ]credits?\b/i.test(clause);
    const generationService = /\bgeneration[- ]services?\b/i.test(clause);
    const subscription = /\b(?:subscriptions?|subscribe[sd]?|plan)\b/i.test(clause);
    const requirement = /\b(?:require[sd]?|mandatory|compulsory|must|need(?:s|ed)?|have to)\b/i.test(clause);
    assert.ok(!((aiCredit && subscription || generationService) && requirement), "Unapproved required AI-credit or generation-service subscription");
  }
}

test("planned Cloud cards publish monthly allowances and separate mailbox storage", () => {
  const pricing = publicPages()["pricing/index.html"];
  const cards = [...pricing.matchAll(/<article class="download-card">([\s\S]*?)<\/article>/g)].map(match => match[1]);
  assert.deepEqual(cards.map(card => card.match(/<h2>([^<]+)<\/h2>/)?.[1]), ["Smart", "Pro", "Max"]);
  for (const [name, price, limits, storage, mail] of [
    ["Smart", "500", "1 website · 3 people", "5 GB shared workspace", "Up to 1 claimable 500 MB mailbox (0.5 GB total mail storage)"],
    ["Pro", "2,000", "10 websites · 5 people", "25 GB shared workspace, including 5 GB bonus", "Up to 10 claimable 500 MB mailboxes (5 GB total mail storage)"],
    ["Max", "5,000", "25 websites · 10 people", "62.5 GB shared workspace, including a 25% bonus", "Up to 25 claimable 500 MB mailboxes (12.5 GB total mail storage)"],
  ]) {
    const card = cards.find(value => value.includes("<h2>" + name + "</h2>"));
    for (const term of ["Coming soon", "₹" + price + "/month", limits, storage, mail]) assert.ok(card?.includes(term), name + " " + term);
  }
  assert.match(pricing, /project and website files, media uploads, and saved exports/);
  assert.match(pricing, /Rendering and compute allowances remain pending before paid checkout opens/);
  assertNoUnapprovedPlanClaims(pricing);
  assert.match(pricing, /Additional shared workspace storage costs ₹39\/month per GB/);
  assert.match(pricing, /Each additional 1 GB mailbox costs ₹49\/month and has its own login/);
  assert.match(pricing, /Each extra GB added to an existing mailbox costs ₹49\/month/);
  assert.match(pricing, /One claimable 500 MB mailbox per eligible paid hosted website with a unique verified custom domain/);
  assert.match(pricing, /Aliases or additional domains on the same website do not create another included mailbox/);
  assert.match(pricing, /Mail storage is separate from shared workspace storage/);
  assert.doesNotMatch(pricing, /billed yearly|annual billing|₹21,600|₹43,200/i);
});


function assertNoObsoleteMailboxClaims(source) {
  assert.doesNotMatch(source, /Included mailbox allowance pending|(?:planned|include[sd]?|with) (?:one |1 )?1 GB (?:business )?mailbox|\b(?:\d+|one) (?:business )?mailbox(?:es)? with (?:1|one)\s*GB\b|(?:mailbox|mail storage)[^.!?\n]{0,40}₹100/i, "Obsolete mailbox allowance");
}

test("obsolete mailbox-first wording is rejected even alongside current allowances", () => {
  const sources = [publicPages()["pricing/index.html"], readFileSync(new URL("../src/recovered-homepage.html", import.meta.url), "utf8"), readFileSync(new URL("../../../docs/cloud-hosting.md", import.meta.url), "utf8")];
  for (const source of sources) {
    for (const obsolete of ["1 mailbox with 1 GB", "5 mailboxes with 1 GB each", "one business mailbox with one GB"]) {
      assert.throws(() => assertNoObsoleteMailboxClaims(source + "\n" + obsolete), /obsolete mailbox allowance|was expected to not match/i);
    }
  }
});

test("mail allowances and ₹49 add-ons match the current guide without activating mail", () => {
  const guide = readFileSync(new URL("../../../docs/cloud-hosting.md", import.meta.url), "utf8");
  const home = readFileSync(new URL("../src/recovered-homepage.html", import.meta.url), "utf8");
  const pricing = publicPages()["pricing/index.html"];
  for (const [plan, amount, sites, people, workspace, mail] of [
    ["Smart", "₹500", 1, 3, "5 GB", "Up to 1 × 500 MB (0.5 GB total)"],
    ["Pro", "₹2,000", 10, 5, "25 GB (20 GB + 5 GB bonus)", "Up to 10 × 500 MB (5 GB total)"],
    ["Max", "₹5,000", 25, 10, "62.5 GB (50 GB + 25% bonus)", "Up to 25 × 500 MB (12.5 GB total)"],
  ]) assert.ok(guide.includes(`| ${plan} | ${amount} | ${sites} | ${people} | ${workspace} | ${mail} |`), plan + " guide row");
  const guideText = guide.replace(/\s+/g, " ");
  assert.match(guideText, /One claimable 500 MB mailbox per eligible paid hosted website with a unique verified custom domain/);
  assert.match(guideText, /Aliases or additional domains on the same website do not create another included mailbox/);
  assert.match(guideText, /Mail storage is separate from shared workspace storage/);
  assert.match(guideText, /Extra shared workspace storage is ₹39 per GB per month/);
  assert.doesNotMatch(guideText, /(?:shared )?workspace storage (?:is|costs) ₹100/i);
  assert.doesNotMatch(pricing, /(?:shared )?workspace storage (?:is|costs) ₹100/i);
  assert.match(guideText, /Each additional 1 GB mailbox costs ₹49 per month and has its own login/);
  assert.match(guideText, /Each extra GB added to an existing mailbox costs ₹49 per month/);
  assert.match(guideText, /Provisioning and public send\/receive are not live/);
  for (const source of [home, pricing, guide]) {
    assertNoObsoleteMailboxClaims(source);
  }
});

test("planned launch uses authorized provider access without a required extra subscription", () => {
  const pricing = publicPages()["pricing/index.html"];
  const guide = readFileSync(new URL("../../../docs/cloud-hosting.md", import.meta.url), "utf8");
  for (const source of [pricing, guide]) {
    const text = source.replace(/\s+/g, " ");
    assert.match(text, /Rendering and compute allowances remain pending before paid checkout opens/);
    assert.match(text, /no separate bapX AI-credit subscription or additional generation-service subscription is required for the planned launch/i);
    assertNoUnapprovedPlanClaims(source);
    assert.doesNotMatch(text, /unlimited (?:rendering|compute)/i);
  }
  assert.match(pricing, /Use your own authorized, supported agent plan or API key/);
  assert.match(guide.replace(/\s+/g, " "), /Bring your own authorized CLI subscription or API credentials/);
});

test("commercial copy guard rejects contradictory wording on either surface", () => {
  const pricing = publicPages()["pricing/index.html"];
  const guide = readFileSync(new URL("../../../docs/cloud-hosting.md", import.meta.url), "utf8");
  for (const source of [pricing, guide]) {
    for (const contradiction of [
      "Rendering fees are billed separately.",
      "A separate charge applies to rendering.",
      "Compute is billed at an additional fee.",
      "A bapX AI-credit subscription is required.",
      "A generation-service subscription is required.",
      "An additional generation service is mandatory.",
    ]) {
      assert.throws(() => assertNoUnapprovedPlanClaims(source + " " + contradiction), /Unapproved/);
    }
  }
});

test("web launch links and plan preview replace native installer promotion", () => {
  const home = readFileSync(new URL("../src/recovered-homepage.html", import.meta.url), "utf8");
  const pages = publicPages();
  const pricing = pages["pricing/index.html"];
  for (const html of [home, pricing]) {
    assert.match(html, /href="https:\/\/app\.bapx\.in\//);
    assert.doesNotMatch(html, /href="(?:https:\/\/(?:www\.)?bapx\.in)?\/download\/?"/i);
  }
  const planPreview = home.match(/<div data-price-route="all"[^>]*>([\s\S]*?)<\/div>\s*<div data-price-route="codex"/)?.[1];
  assert.ok(planPreview, "homepage plan preview exists");
  assert.deepEqual([...planPreview.matchAll(/<strong>bapX ([^<]+)<\/strong>/g)].map(match => match[1]), ["Smart", "Pro", "Max"]);
  for (const [name, allowance] of [["Smart", "up to 1 claimable 500 MB mailbox (0.5 GB total mail storage)"], ["Pro", "up to 10 claimable 500 MB mailboxes (5 GB total mail storage)"], ["Max", "up to 25 claimable 500 MB mailboxes (12.5 GB total mail storage)"]]) {
    const entry = [...planPreview.matchAll(/<strong>bapX ([^<]+)<\/strong>[\s\S]*?<small>([^<]+)<\/small>/g)].find(match => match[1] === name);
    assert.ok(entry?.[2].includes(allowance), name + " mailbox allowance");
  }
  assert.match(home, /One claimable 500 MB mailbox per eligible paid hosted website with a unique verified custom domain/);
  assert.match(home, /Aliases or additional domains on the same website do not create another included mailbox/);
  assert.match(home, /Mail storage is separate from shared workspace storage/);
  for (const amount of ["₹500/month", "₹2,000/month", "₹5,000/month"]) assert.ok(home.includes(amount));
  assert.match(home, /Paid checkout is not open/);
  assert.match(pricing, /Hosted-site email remains planned/);
  assert.match(pages["download/index.html"], /content="0;url=https:\/\/app\.bapx\.in\//);
  assert.doesNotMatch(pages["download/index.html"], /Choose your platform|\.dmg|\.apk|Download pending/i);
});

test("homepage, pricing and signup publish the same planned launch date", () => {
  const home = readFileSync(new URL("../src/recovered-homepage.html", import.meta.url), "utf8");
  const pricing = publicPages()["pricing/index.html"];
  const signup = accountPages()["signup/index.html"];
  const date = "5 February 2027 (IST)";
  for (const html of [home, pricing, signup]) {
    assert.ok(html.includes(date), "launch notice must use the approved date");
    assert.doesNotMatch(html, /1 January 2027|delete test accounts|test accounts and their data will be deleted/i);
  }
  assert.match(home, /<meta name="description"[^>]*5 February 2027 \(IST\)/);
  assert.match(home, /<meta property="og:description"[^>]*5 February 2027 \(IST\)/);
  assert.match(home, /test accounts are temporary/i);
  assert.match(signup, /test accounts are temporary/i);
  assert.match(pricing, /checkout is closed/);
  assert.match(signup, /id="open-signup-request"[^>]*hidden/);
  assert.match(signup, /id="open-signup-finish"[^>]*hidden/);
  assert.match(signup, /Creating an account does not include hosting or start billing/);
  for (const html of [home, pricing, signup]) {
    assert.doesNotMatch(html, /₹\s*0\b|bapX Free|Solo, local only|Free solo local use|Create free account|Create a free bapX account/i);
  }
});
