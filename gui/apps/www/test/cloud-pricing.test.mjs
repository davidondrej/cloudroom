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
    ["Smart", "500", "1 website · 3 people", "5 GB shared workspace", "1 mailbox with 1 GB"],
    ["Pro", "2,000", "10 websites · 5 people", "25 GB shared workspace, including 5 GB bonus", "Included mailbox allowance pending"],
    ["Max", "5,000", "25 websites · 10 people", "62.5 GB shared workspace, including a 25% bonus", "5 mailboxes with 1 GB each"],
  ]) {
    const card = cards.find(value => value.includes("<h2>" + name + "</h2>"));
    for (const term of ["Coming soon", "₹" + price + "/month", limits, storage, mail]) assert.ok(card?.includes(term), name + " " + term);
  }
  assert.match(pricing, /project and website files, media uploads, and saved exports/);
  assert.match(pricing, /Rendering and compute allowances remain pending before paid checkout opens/);
  assertNoUnapprovedPlanClaims(pricing);
  assert.match(pricing, /₹100\/month per GB/);
  assert.match(pricing, /Each additional mailbox costs ₹100\/month/);
  assert.doesNotMatch(pricing, /billed yearly|annual billing|₹21,600|₹43,200/i);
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
  assert.match(home, /bapX Smart[\s\S]*?1 planned 1 GB business mailbox/);
  for (const amount of ["₹500/month", "₹2,000/month", "₹5,000/month"]) assert.ok(home.includes(amount));
  assert.match(home, /Included mailbox allowance pending/);
  assert.match(home, /Paid checkout is not open/);
  assert.match(pricing, /Hosted-site email is planned for eligible sites on verified domains/);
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
