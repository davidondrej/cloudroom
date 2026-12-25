import { describe, expect, it } from "vitest";
import {
  FUZZY_MATCH_QUERY_MAX_LENGTH,
  createPathMatcher,
  fuzzyMatchPaths,
  fuzzyMatchText,
} from "../src/index.js";
import { createFzf } from "../src/fzf.js";

describe("fuzzyMatchPaths", () => {
  it("keeps positions stable across identical searches", () => {
    const args = {
      items: ["\n\naa>", "\ud800aaaaaaaa/aa"],
      query: "\n>",
      getPath: (path: string) => path,
      limit: 1,
    };

    const first = fuzzyMatchPaths(args);
    expect(fuzzyMatchPaths(args)).toEqual(first);
  });

  it("returns the first limited paths for an empty query", () => {
    const paths = ["src/a.ts", "src/b.ts", "src/c.ts"];

    expect(
      fuzzyMatchPaths({
        items: paths,
        query: "",
        getPath: (path) => path,
        limit: 2,
      }).map((match) => match.item),
    ).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("returns no matches for an empty item list", () => {
    expect(
      fuzzyMatchPaths({
        items: [],
        query: "prompt",
        getPath: (path) => path,
        limit: 8,
      }),
    ).toEqual([]);
  });

  it("returns no matches when the limit is zero", () => {
    expect(
      fuzzyMatchPaths({
        items: ["src/a.ts"],
        query: "a",
        getPath: (path) => path,
        limit: 0,
      }),
    ).toEqual([]);
  });

  it("ranks direct filename and path-boundary matches first", () => {
    const paths = [
      "fixtures/generated/prompt-log.ts",
      "apps/app/src/components/promptbox/PromptBox.tsx",
      "apps/app/src/components/promptbox/PromptMentionMenu.tsx",
      "apps/app/src/hooks/usePromptDraftStorage.ts",
    ];

    const matches = fuzzyMatchPaths({
      items: paths,
      query: "prompt",
      getPath: (path) => path,
      limit: 3,
    });

    expect(matches.map((match) => match.item)).toEqual([
      "apps/app/src/components/promptbox/PromptBox.tsx",
      "apps/app/src/components/promptbox/PromptMentionMenu.tsx",
      "fixtures/generated/prompt-log.ts",
    ]);
  });

  it("matches subsequence queries", () => {
    const matches = fuzzyMatchPaths({
      items: [
        "apps/app/src/components/promptbox/PromptBox.tsx",
        "apps/app/src/components/promptbox/PromptMentionMenu.tsx",
      ],
      query: "pmtbx",
      getPath: (path) => path,
      limit: 5,
    });

    expect(matches[0].item).toBe(
      "apps/app/src/components/promptbox/PromptBox.tsx",
    );
    expect(matches[0].positions.length).toBeGreaterThan(0);
  });

  it("supports slash queries when paths use backslash separators", () => {
    const matches = fuzzyMatchPaths({
      items: [
        "apps\\app\\src\\components\\promptbox\\PromptBox.tsx",
        "apps\\app\\src\\views\\PromptBox.tsx",
      ],
      query: "comp/prompt",
      getPath: (path) => path,
      limit: 5,
    });

    expect(matches.map((match) => match.item)).toEqual([
      "apps\\app\\src\\components\\promptbox\\PromptBox.tsx",
    ]);
  });

  it("keeps an earlier directory match when the best filename match would skip the next segment", () => {
    const matches = fuzzyMatchPaths({
      items: ["application/spec/app.ts", "app/spec.ts"],
      query: "app/spec",
      getPath: (path) => path,
      limit: 2,
    });

    expect(matches.map((match) => match.item)).toEqual([
      "app/spec.ts",
      "application/spec/app.ts",
    ]);
  });

  it("treats exact directory prefixes as scoped path searches", () => {
    const matches = fuzzyMatchPaths({
      items: [
        "apps/cli/src/commands/guide.ts",
        "plans/c.md",
        "plans/b.md",
        "plans/a.md",
        "apps/cli/src/commands/status.ts",
      ],
      query: "plans/",
      getPath: (path) => path,
      limit: 8,
    });

    expect(matches.map((match) => match.item)).toEqual([
      "plans/a.md",
      "plans/b.md",
      "plans/c.md",
    ]);
  });

  it("ranks files under a matching directory before the slash is typed", () => {
    const paths = [
      "packages/db/test/query-plans.test.ts",
      "packages/workflow-runtime/src/playback.ts",
      "packages/agent-runtime/src/codex/generated/codex-app-server/schema/v2/TurnPlanStep.ts",
      "apps/server/src/services/threads/thread-execution-plan.ts",
      "plans/askuserquestion-option-preview.md",
      "plans/background-command-support.md",
      "plans/environment-branch-display.md",
    ];

    for (const query of ["pl", "pla", "plan", "plans"]) {
      const matches = fuzzyMatchPaths({
        items: paths,
        query,
        getPath: (path) => path,
        limit: 3,
      });

      expect(matches.map((match) => match.item.startsWith("plans/"))).toEqual([
        true,
        true,
        true,
      ]);
    }
  });

  it("scores exact directory-prefix matches above unrelated slash fuzzy matches", () => {
    const exactPrefixMatch = fuzzyMatchPaths({
      items: ["plans/code-quality-follow-ups.md"],
      query: "plans/",
      getPath: (path) => path,
      limit: 1,
    })[0];
    const unrelatedSlashMatch = fuzzyMatchPaths({
      items: ["plans-local/local.pak"],
      query: "plans/",
      getPath: (path) => path,
      limit: 1,
    })[0];

    expect(exactPrefixMatch?.score).toBeGreaterThan(
      unrelatedSlashMatch?.score ?? 0,
    );
  });

  it("fuzzy matches the leaf inside an exact directory prefix", () => {
    const matches = fuzzyMatchPaths({
      items: [
        "plans/code-quality-follow-ups.md",
        "plans/timeline-bundle-unification.md",
        "packages/generated/unification.ts",
      ],
      query: "plans/uni",
      getPath: (path) => path,
      limit: 8,
    });

    expect(matches.map((match) => match.item)).toEqual([
      "plans/timeline-bundle-unification.md",
    ]);
  });

  it("does not treat slash-separated path segments as typo-corrected terms", () => {
    const matches = fuzzyMatchPaths({
      items: [
        "packages/generated/unification.ts",
        "plans/timeline-bundle-unification.md",
        "docs/plans-unification.md",
      ],
      query: "plaxs/uni",
      getPath: (path) => path,
      limit: 8,
    });

    expect(matches.map((match) => match.item)).not.toContain(
      "plans/timeline-bundle-unification.md",
    );
  });

  it("boosts basename matches for the final path segment", () => {
    const matches = fuzzyMatchPaths({
      items: [
        "apps/app/src/components/pickers/EnvironmentPicker.tsx",
        "apps/app/src/views/PromptBox.tsx",
        "apps/app/src/components/promptbox/PromptBox.tsx",
      ],
      query: "app/comp/pmtbx",
      getPath: (path) => path,
      limit: 8,
    });

    expect(matches[0].item).toBe(
      "apps/app/src/components/promptbox/PromptBox.tsx",
    );
  });

  it("merges exact-prefix and structured path matches", () => {
    const matches = fuzzyMatchPaths({
      items: ["src/test/test/file.ts", "src/test/file.ts", "test/src/file.ts"],
      query: "test/file",
      getPath: (path) => path,
      limit: 10,
    });

    expect(matches.map((match) => match.item)).toEqual([
      "test/src/file.ts",
      "src/test/file.ts",
      "src/test/test/file.ts",
    ]);
  });

  it("includes directory-prefix positions when matching a leaf query", () => {
    const matches = fuzzyMatchPaths({
      items: ["src/foo/util-helper.ts"],
      query: "src/util",
      getPath: (path) => path,
      limit: 10,
    });

    expect(matches[0].positions).toEqual([0, 1, 2, 3, 8, 9, 10, 11]);
  });

  it("does not return slash segment matches that require typo correction", () => {
    const matches = fuzzyMatchPaths({
      items: ["plans-foo-bar/file.ts"],
      query: "plnas/file",
      getPath: (path) => path,
      limit: 10,
    });

    expect(matches).toEqual([]);
  });

  it("returns no matches for slash-only queries", () => {
    const matches = fuzzyMatchPaths({
      items: ["src/a.ts", "plans/a.md"],
      query: "///",
      getPath: (path) => path,
      limit: 10,
    });

    expect(matches).toEqual([]);
  });

  it("handles repeated slashes between path query segments", () => {
    const matches = fuzzyMatchPaths({
      items: ["src/foo/util-helper.ts", "src/other/readme.md"],
      query: "src//util",
      getPath: (path) => path,
      limit: 10,
    });

    expect(matches.map((match) => match.item)).toEqual([
      "src/foo/util-helper.ts",
    ]);
  });

  it("matches unicode path queries", () => {
    const matches = fuzzyMatchPaths({
      items: ["docs/café.md", "docs/cafe-notes.md"],
      query: "café",
      getPath: (path) => path,
      limit: 10,
    });

    expect(matches[0].item).toBe("docs/café.md");
  });

  it("rejects overlong queries before running path matching", () => {
    const matches = fuzzyMatchPaths({
      items: ["src/a.ts"],
      query: "a".repeat(FUZZY_MATCH_QUERY_MAX_LENGTH + 1),
      getPath: (path) => path,
      limit: 10,
    });

    expect(matches).toEqual([]);
  });
});

interface ThreadSearchFixture {
  id: string;
  title: string;
}

function getThreadSearchText(thread: ThreadSearchFixture): string {
  return thread.title;
}

function getThreadSearchAliases(
  thread: ThreadSearchFixture,
): readonly string[] {
  return [thread.id];
}

describe("fuzzyMatchText", () => {
  it("returns the first limited items for an empty query", () => {
    const items = ["Alpha", "Beta", "Gamma"];

    expect(
      fuzzyMatchText({
        items,
        query: "",
        getText: (item) => item,
        limit: 2,
      }).map((match) => match.item),
    ).toEqual(["Alpha", "Beta"]);
  });

  it("ignores extra whitespace between query words", () => {
    const items = ["New thread", "New  thread", "Next thread"];

    expect(
      fuzzyMatchText({
        items,
        query: "  new  thread  ",
        getText: (item) => item,
        limit: items.length,
      }).map((match) => match.item),
    ).toEqual(["New  thread", "New thread"]);
    expect(
      fuzzyMatchText({
        items,
        query: "  ",
        getText: (item) => item,
        limit: 2,
      }).map((match) => match.item),
    ).toEqual(["New thread", "New  thread"]);
  });

  it("matches query words in any order", () => {
    const items = ["Toggle sidebar", "New thread", "fix/login-bug"];

    for (const [query, expected] of [
      ["thread new", "New thread"],
      ["sidebar toggle", "Toggle sidebar"],
      ["login fix", "fix/login-bug"],
    ]) {
      expect(
        fuzzyMatchText({
          items,
          query,
          getText: (item) => item,
          limit: items.length,
        }).map((match) => match.item),
      ).toEqual([expected]);
    }
  });

  it("matches non-contiguous title queries", () => {
    const threads: ThreadSearchFixture[] = [
      { id: "thr_research", title: "Research notes" },
      { id: "thr_prompt", title: "Prompt mention improvements" },
      { id: "thr_release", title: "Release checklist" },
    ];

    const matches = fuzzyMatchText({
      items: threads,
      query: "pmi",
      getText: getThreadSearchText,
      getAliases: getThreadSearchAliases,
      limit: 3,
    });

    expect(matches.map((match) => match.item.id)).toEqual(["thr_prompt"]);
    expect(matches[0].positions.length).toBeGreaterThan(0);
  });

  it("matches case-insensitively regardless of query casing", () => {
    const items = ["atlas-web", "Beacon API"];

    expect(
      fuzzyMatchText({
        items,
        query: "AW",
        getText: (item) => item,
        limit: items.length,
      }).map((match) => match.item),
    ).toEqual(["atlas-web"]);
    expect(
      fuzzyMatchText({
        items,
        query: "beacon api",
        getText: (item) => item,
        limit: items.length,
      }).map((match) => match.item),
    ).toEqual(["Beacon API"]);
  });

  it("matches secondary text values such as ids", () => {
    const threads: ThreadSearchFixture[] = [
      { id: "thr_alpha", title: "Design review" },
      { id: "thr_beta", title: "Implementation plan" },
    ];

    expect(
      fuzzyMatchText({
        items: threads,
        query: "beta",
        getText: getThreadSearchText,
        getAliases: getThreadSearchAliases,
        limit: 3,
      }).map((match) => match.item.id),
    ).toEqual(["thr_beta"]);
  });

  it("ranks primary text matches ahead of stronger alias matches", () => {
    const models = [
      {
        id: "openrouter/nvidia/nemotron-3-ultra-550b-a55b",
        label: "NVIDIA: Nemotron 3 Ultra",
      },
      {
        id: "openai/gpt-5.5",
        label: "GPT-5.5",
      },
    ];

    expect(
      fuzzyMatchText({
        items: models,
        query: "55",
        getText: (model) => model.label,
        getAliases: (model) => [model.id],
        limit: models.length,
      }).map((match) => match.item.label),
    ).toEqual(["GPT-5.5", "NVIDIA: Nemotron 3 Ultra"]);
  });

  it("keeps deterministic ordering for equal text matches", () => {
    const threads: ThreadSearchFixture[] = [
      { id: "thr_b", title: "Shared title" },
      { id: "thr_a", title: "Shared title" },
    ];

    expect(
      fuzzyMatchText({
        items: threads,
        query: "shared",
        getText: getThreadSearchText,
        getAliases: getThreadSearchAliases,
        limit: 3,
      }).map((match) => match.item.id),
    ).toEqual(["thr_b", "thr_a"]);
  });

  it("returns no matches when the query is too long", () => {
    expect(
      fuzzyMatchText({
        items: ["Alpha"],
        query: "a".repeat(FUZZY_MATCH_QUERY_MAX_LENGTH + 1),
        getText: (item) => item,
        limit: 3,
      }),
    ).toEqual([]);
  });
});

describe("slab isolation, unicode, fallback, and createPathMatcher", () => {
  it("isolates scratch-buffer state across consecutive candidates", () => {
    const isolated = createFzf(["\n\naa>"], "smart-case")("\n>");
    const afterLonger = createFzf(["\n>>>>", "\n\naa>"], "smart-case")("\n>");
    const second = afterLonger.find((hit) => hit.index === 1);

    expect(isolated).toHaveLength(1);
    expect(second?.score).toBe(isolated[0]!.score);
    expect(second?.start).toBe(0);
    expect([...(second?.positions ?? [])].sort((a, b) => a - b)).toEqual([
      0, 4,
    ]);
  });

  it("keeps scores, starts, and positions invariant under candidate shuffling", () => {
    const pool = [
      "\n>>>>",
      "\n\naa>",
      "src/components/Timeline.tsx",
      "docs/cafe\u0301.md",
      "docs/café.md",
      "\ud800aaaaaaaa/aa",
      "src/İstanbul/file.ts",
    ];
    const normalize = (items: readonly string[], query: string) =>
      createFzf(
        items,
        "smart-case",
      )(query)
        .map((hit) => ({
          text: items[hit.index]!,
          score: hit.score,
          start: hit.start,
          positions: [...hit.positions].sort((a, b) => a - b),
        }))
        .sort((a, b) =>
          a.text < b.text ? -1 : a.text > b.text ? 1 : a.score - b.score,
        );

    const reversed = [...pool].reverse();
    for (const query of ["\n>", "cafe", "café", "tim", "i", "aa"]) {
      expect(normalize(reversed, query)).toEqual(normalize(pool, query));
    }
  });

  it("handles Unicode fold boundaries, combining marks, surrogates, and the V2->V1 fallback", () => {
    const boundaryChars = [
      String.fromCharCode(191),
      String.fromCharCode(192),
      "ß",
      "ø",
      "ǅ",
      "ᴀ",
      "Ấ",
      "ự",
      String.fromCharCode(8580),
      String.fromCharCode(8581),
      "\ud800",
      "😀",
    ];
    const find = createFzf(boundaryChars, "case-insensitive");
    for (const ch of boundaryChars) {
      const hits = find(ch);
      if (ch === "ǅ") {
        // Titlecase "ǅ" classifies as LOWER (toUpperCase() !== self), so its
        // case-insensitive text rune stays U+01C5 while the query lowercases to U+01C6.
        expect(hits).toEqual([]);
      } else {
        expect(hits.length).toBeGreaterThan(0);
      }
    }
    expect(createFzf(["ǅ"], "smart-case")("ǅ")).toHaveLength(1);
    // "İ" lowercases to two UTF-16 code units ("i\u0307"), matching fzf's single-unit behavior.
    expect(createFzf(["aİb"], "case-insensitive")("İ")).toEqual([]);

    const v2Text = "x".repeat(1020) + "ab";
    const v1Text = "x".repeat(1021) + "ab";
    const query = "a".repeat(50) + "b".repeat(50);
    const v2Hit = createFzf([v2Text], "smart-case")(query);
    const v1Hit = createFzf([v1Text], "smart-case")(query);
    expect(v2Hit).toEqual([]);
    expect(v1Hit).toEqual([]);

    const matchedV2 = "x".repeat(1024 - 100) + query;
    const matchedV1 = "x".repeat(1025 - 100) + query;
    expect(createFzf([matchedV2], "smart-case")(query)[0]?.positions.size).toBe(
      100,
    );
    expect(createFzf([matchedV1], "smart-case")(query)[0]?.positions.size).toBe(
      100,
    );
  });

  it("matches fuzzyMatchPaths identically through createPathMatcher", () => {
    const items = [
      "src/a/b/c/d/e/f/g/h/i/j.ts",
      "a/b/c/d/e/f/g/h/Target.ts",
      "apps\\app\\src\\components\\promptbox\\PromptBox.tsx",
      "apps/app/src/components/promptbox/PromptBox.tsx",
      "plans/code-quality-follow-ups.md",
      "docs/cafe\u0301.md",
      "src/İstanbul/file.ts",
      "\n>>>>",
      "\n\naa>",
    ];
    const matcher = createPathMatcher(items, (path) => path);
    const queries = [
      "",
      "///",
      "a/b/c/d/e/f/g/h/i",
      "comp/prompt",
      "plans/",
      "plans/code",
      "café",
      "istanbul",
      "\n>",
      "nonexistentxyz",
    ];
    for (const query of queries) {
      for (const limit of [0, 1, 2, 20]) {
        expect(matcher.search(query, limit)).toEqual(
          fuzzyMatchPaths({
            items,
            query,
            getPath: (path) => path,
            limit,
          }),
        );
      }
    }
  });

  it("ranks ultra-long folder segments and high-repeat plain paths identically to exact scores", () => {
    const longDirs = [
      `qa${"b".repeat(26_000)}/file.ts`,
      `qa${"b".repeat(25_000)}/file.ts`,
    ];
    const longOneShot = fuzzyMatchPaths({
      items: longDirs,
      query: "qa",
      getPath: (path) => path,
      limit: 2,
    });
    const longPrepared = createPathMatcher(longDirs, (path) => path).search(
      "qa",
      2,
    );
    expect(longOneShot.map((m) => m.item)).toEqual([longDirs[1], longDirs[0]]);
    expect(longOneShot[0]!.score).toBe(1_005_000);
    expect(longOneShot[1]!.score).toBe(1_004_000);
    expect(longPrepared).toEqual(longOneShot);

    const repeatPaths = ["aa/x.ts", `aa/${"aa".repeat(2050)}.ts`];
    const repeatOneShot = fuzzyMatchPaths({
      items: repeatPaths,
      query: "aa",
      getPath: (path) => path,
      limit: 1,
    });
    const repeatPrepared = createPathMatcher(
      repeatPaths,
      (path) => path,
    ).search("aa", 1);
    expect(repeatOneShot[0]!.item).toBe(repeatPaths[1]);
    expect(repeatOneShot[0]!.score).toBeGreaterThan(1_035_000);
    expect(repeatPrepared).toEqual(repeatOneShot);
  });
});
