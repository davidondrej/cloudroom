import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { publicPages } from "../src/pages.ts";
import { accountPages } from "../src/auth/pages.ts";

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
  assert.doesNotMatch(pricing, /Rendering charges, where applicable, are separate/i);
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
    assert.doesNotMatch(text, /Rendering charges, where applicable, are separate|unlimited (?:rendering|compute)/i);
  }
  assert.match(pricing, /Use your own authorized, supported agent plan or API key/);
  assert.match(guide.replace(/\s+/g, " "), /Bring your own authorized CLI subscription or API credentials/);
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
