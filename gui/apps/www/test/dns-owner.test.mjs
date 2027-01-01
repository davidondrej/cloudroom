import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../public/admin/index.js", import.meta.url), "utf8");
const dnsRecord = { name: "mail-target.example.test.", value: "192.0.2.30", ttl: 300 };

async function inspect(payload, responseStatus = 200) {
  const elements = new Map();
  const calls = [];
  function element(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        textContent: "", hidden: true, children: [], options: [1],
        value: id === "dns-type" ? "A" : "mail.bapx.in",
        addEventListener() {}, hasAttribute: () => true,
        classList: { toggle() {} },
        replaceChildren() { this.children = []; },
        insertRow() {
          const row = { children: [], insertCell() { const cell = { textContent: "" }; this.children.push(cell); return cell; } };
          this.children.push(row);
          return row;
        },
      });
    }
    return elements.get(id);
  }
  const ctx = runInNewContext(`${source}\nview = "domains"; loadDnsRecords();`, {
    document: { getElementById: element }, addEventListener() {},
    fetch: async (path, opts) => {
      calls.push([path, opts.method ?? "GET"]);
      return { status: responseStatus, ok: responseStatus === 200, json: async () => payload };
    },
  });
  await ctx;
  assert.deepEqual(calls, [["/api/admin/domains/mail.bapx.in/A", "GET"]]);
  return { status: element("dns-status").textContent, rows: element("dns-records").children,
    hidden: element("dns-answer").hidden };
}

test("DNS exact owner is only a resolver observation, not ownership or mail proof", async () => {
  const r = await inspect({ name: "mail.bapx.in", type: "A", status: "answered", answerScope: "direct", records: [{ ...dnsRecord, name: "mail.bapx.in." }] });
  assert.match(r.status, /Exact record owner/i);
  assert.match(r.status, /not ownership or mail delivery verification/i);
  assert.equal(r.hidden, false);
});

test("DNS alias and unknown old responses do not imply a direct owner", async () => {
  const indirect = await inspect({ name: "mail.bapx.in", type: "A", status: "answered", answerScope: "indirect", records: [dnsRecord] });
  assert.match(indirect.status, /not a direct record/i);
  assert.equal(indirect.rows[0].children[0].textContent, dnsRecord.name);
  const unknown = await inspect({ name: "mail.bapx.in", type: "A", status: "answered", records: [dnsRecord] });
  assert.match(unknown.status, /owner not assessed/i);
});

test("DNS absence and resolver failures keep their distinct messages", async () => {
  const missing = await inspect({ name: "mail.bapx.in", type: "A", status: "not_found", answerScope: "none", records: [] });
  assert.match(missing.status, /could not find the name/i);
  assert.equal(missing.hidden, true);
  const empty = await inspect({ name: "mail.bapx.in", type: "A", status: "no_data", answerScope: "none", records: [] });
  assert.match(empty.status, /no A records/i);
  const error = await inspect({ message: "DNS lookup unavailable. Try again." }, 503);
  assert.match(error.status, /DNS lookup unavailable/i);
});
