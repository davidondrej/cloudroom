import { describe, expect, it } from "vitest";
import { formatRoute, isUntrustedAuthor, matchesFilter, parseFilterQuery, parseRoute, suggestQualifiers } from "./src/query.js";

describe("github query, routes, and safety helpers", () => {
  it("parses and formats panel routes", () => {
    expect(parseRoute("issues/acme/demo/7")).toEqual({ view: "issue", repo: "acme/demo", number: 7 });
    expect(parseRoute("pulls/acme/demo/11")).toEqual({ view: "pull", repo: "acme/demo", number: 11 });
    expect(parseRoute("new")).toEqual({ view: "new" });
    expect(formatRoute({ view: "pull", repo: "acme/demo", number: 9 })).toBe("pulls/acme/demo/9");
  });

  it("matches qualifier filters, builds suggestions, and detects outside authors", () => {
    const q = parseFilterQuery('is:open label:"high prio" assignee:@me login');
    const item = {
      repo: "acme/demo",
      number: 7,
      kind: "issue" as const,
      title: "Fix login crash",
      state: "OPEN",
      author: "stranger",
      authorAssociation: "NONE",
      labels: ["high prio"],
      assignees: ["david"],
      url: "https://github.com/acme/demo/issues/7",
      body: "",
      updatedAt: "2026-11-27T00:00:00Z",
    };
    expect(matchesFilter(item, q, "david")).toBe(true);
    expect(isUntrustedAuthor(item, "david")).toBe(true);
    expect(isUntrustedAuthor({ author: "david", authorAssociation: "NONE" }, "david")).toBe(false);
    expect(isUntrustedAuthor({ author: "app/dependabot", authorAssociation: "MEMBER" }, "david")).toBe(true);

    const hints = suggestQualifiers("label:hi", { users: ["david"], labels: ["high prio", "bug"], repos: ["acme/demo"] }, "issue", "david");
    expect(hints).toEqual([{ insert: 'label:"high prio" ', label: "high prio" }]);
  });
});
