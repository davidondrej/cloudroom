import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, isRetryableAssistantError } from "@earendil-works/pi-ai";
import {
  formatSkillsForPrompt,
  ModelRuntime,
  SettingsManager,
  type Skill,
} from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";
import { fitImages, summarizeFromCache } from "../../../../../core/src/runtime/pi-requests.mjs";
import { getSupportedThinkingLevels } from "./catalog.js";
import { buildPiChildEnv } from "./pi-launch.js";
import {
  fitLocalCompaction,
  fitLocalMaxTokens,
  fitLocalSystemPrompt,
  registerLocalProviders,
  ROOM_PI_EXTENSION_SOURCE,
  shouldContinueLocalLength,
  stripLocalReasoningEffort,
} from "./room-pi-extension.js";

it("sends Uncensored at most 10 images and under 4 MiB, dropping the oldest (#3829)", () => {
  const shot = (n: number, size = 440_000) => ({ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${n}${"A".repeat(size)}` } }] });
  const payload = { model: "m", messages: [...Array.from({ length: 11 }, (_, n) => shot(n)), { role: "user", content: "hi" }] };
  expect(JSON.stringify(payload).length).toBeGreaterThan(4.5 * 1024 * 1024);
  fitImages(payload, "uncensored");
  const urls = payload.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).map((p) => ("image_url" in p ? p.image_url!.url.slice(22, 24) : "-"));
  expect(urls).toEqual(["-", "-", "2A", "3A", "4A", "5A", "6A", "7A", "8A", "9A", "10"]);
  expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThanOrEqual(4 * 1024 * 1024);

  // With a reply after each image, half go at once and the same ones stay out, so the prompt cache breaks once per six images.
  const omitted = (images: number) =>
    fitImages({ messages: Array.from({ length: images }, (_, n) => [shot(n, 9), { role: "assistant", content: "ok" }]).flat().slice(0, -1) }, "uncensored");
  expect([10, 11, 16, 17].map(omitted)).toEqual([0, 6, 6, 12]);
});

it("compacts our own models from the prompt cache, and leaves anything doubtful to Pi", async () => {
  const entry = (id: string, message: object) => ({ type: "message", id, message });
  const reply = { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "c", name: "read", arguments: {} }] };
  const result = (text: string) => ({ role: "toolResult", toolCallId: "c", content: [{ type: "text", text }] });
  const chat = [entry("task", { role: "user" }), entry("reply", reply), entry("result", result("x".repeat(9_000))), entry("next", { role: "user" }), entry("later", { role: "assistant" })];
  const last = { payload: { tools: ["read"], max_tokens: 1, reasoning_effort: "high", messages: ["system", "task"] }, leaf: "task", provider: "uncensored", model: "m", at: Date.now(), tokens: 200_000 };
  let sent: { messages: unknown[] } | undefined;
  const compact = async (text: string, { stopReason = "stop", kept = "reply", at = last.at, effort = "high", extra = {} as Record<string, unknown>, tokens = last.tokens } = {}) => {
    sent = undefined;
    const complete = async (_model: unknown, context: { messages: unknown[] }, options: { maxTokens: number; onPayload: (payload: object) => typeof sent }) => {
      sent = options.onPayload({ max_tokens: options.maxTokens, messages: context.messages });
      return { stopReason, content: [{ type: "text", text }] };
    };
    const preparation = { firstKeptEntryId: kept, tokensBefore: 1, fileOps: { read: new Set(["a.ts"]), written: new Set(), edited: new Set() } };
    const done = await summarizeFromCache({ ...last, tokens, payload: { ...last.payload, reasoning_effort: effort, ...extra }, at }, { preparation, branchEntries: chat, signal: new AbortController().signal }, { model: { provider: "uncensored", id: "m", maxTokens: 32_768 }, modelRegistry: { complete } });
    return done?.compaction.summary;
  };
  const checkpoint = "## Goal\nShip it\n## Next Steps\n1. Test";
  expect(await compact(`Sure.\n${checkpoint}`)).toBe(`${checkpoint}\n\n<read-files>\na.ts\n</read-files>`);
  // The last request word for word (with reasoning lowered to low), then only its answer, then the ask.
  expect(sent).toEqual({ tools: ["read"], max_tokens: 32_768, reasoning_effort: "low", messages: ["system", "task", reply, result("x".repeat(2_000)), expect.objectContaining({ role: "user" })] });
  await compact(checkpoint, { effort: "none" });
  expect(sent).toEqual(expect.objectContaining({ reasoning_effort: "none" }));
  await compact(checkpoint, { tokens: 250_000, extra: { thinking: { type: "enabled", budget_tokens: 16_000 } } });
  expect(sent).toEqual(expect.objectContaining({ thinking: { type: "enabled", budget_tokens: 2_136 } }));

  expect(await compact("The ## Goal is clear. I fixed the bug.")).toBeUndefined();
  expect(await compact("## Goal\nI can't help with that.")).toBeUndefined();
  expect(await compact(checkpoint, { stopReason: "length" })).toBeUndefined();
  // Too old for the cache, or Pi would drop a message this request never showed the model.
  for (const doubt of [{ at: Date.now() - 301_000 }, { kept: "later" }]) {
    expect(await compact(checkpoint, doubt)).toBeUndefined();
    expect(sent).toBeUndefined();
  }
});

it("undoes Pi's max_tokens 1 for a local server with a small context (#3978)", () => {
  const sent = (provider: string, maxTokens: number) => {
    const payload: { max_tokens?: number } = { max_tokens: maxTokens };
    fitLocalMaxTokens(payload, { provider, maxTokens: 4096 });
    return payload.max_tokens;
  };
  expect(sent("llamacpp", 1)).toBe(4096);
  expect(sent("lmstudio", 1)).toBe(4096);
  expect(sent("ollama", 1033)).toBe(4096);
  expect(sent("vllm", 1)).toBeUndefined();
  expect(sent("mlx", 1)).toBe(1);
  expect(sent("llamacpp", 4096)).toBe(4096);

  const llamaPayload: Record<string, unknown> = { max_tokens: 1 };
  fitLocalMaxTokens(llamaPayload, {
    provider: "llamacpp",
    maxTokens: 8192,
    reasoning: true,
  });
  expect(llamaPayload).toEqual({
    max_tokens: 8192,
    reasoning_budget_tokens: 3686,
    reasoning_budget_message: "\n\nI have enough to act now.\n",
  });

  const nonReasoning: Record<string, unknown> = { max_tokens: 8192 };
  fitLocalMaxTokens(nonReasoning, {
    provider: "llamacpp",
    maxTokens: 8192,
    reasoning: false,
  });
  expect(nonReasoning).toEqual({ max_tokens: 8192 });

  const ollamaPayload: Record<string, unknown> = { max_tokens: 8192 };
  fitLocalMaxTokens(ollamaPayload, {
    provider: "ollama",
    maxTokens: 8192,
    reasoning: true,
  });
  expect(ollamaPayload).toEqual({ max_tokens: 8192 });
});

it("auto-continues local output-limit cutoffs only when visible progress was made", () => {
  const local = { provider: "llamacpp", maxTokens: 4096 };
  const partial = [
    {
      role: "assistant",
      stopReason: "length",
      usage: { output: 4096 },
      content: [{ type: "text", text: "Halfway done" }],
    },
  ];
  expect(shouldContinueLocalLength(partial, local, 0, false)).toBe(true);
  expect(shouldContinueLocalLength(partial, local, 1, false)).toBe(true);
  expect(shouldContinueLocalLength(partial, local, 2, false)).toBe(false);
  expect(shouldContinueLocalLength(partial, local, 0, true)).toBe(false);
  expect(
    shouldContinueLocalLength(partial, { provider: "anthropic", maxTokens: 4096 }, 0, false),
  ).toBe(false);
  // Context-clamped (< maxTokens): let Pi's overflow compaction handle it.
  expect(
    shouldContinueLocalLength(
      [{ ...partial[0], usage: { output: 512 } }],
      local,
      0,
      false,
    ),
  ).toBe(false);
  // Thinking-only loop (0 visible text): one try without thinking.
  const thoughtOnly = [{ ...partial[0], content: [{ type: "thinking", thinking: "looping forever..." }] }];
  expect(shouldContinueLocalLength(thoughtOnly, local, 0, false)).toBe("answer");
  expect(shouldContinueLocalLength(thoughtOnly, local, 1, false)).toBe(false);
});

const localModel = (id: string, reasoning: boolean) => ({
  id,
  name: id,
  reasoning,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 32768,
  maxTokens: 8192,
});

async function localRuntime() {
  const runtime = await ModelRuntime.create({
    modelsPath: null,
    allowModelNetwork: false,
  });
  registerLocalProviders(
    runtime as unknown as {
      registerProvider: (name: string, config: Record<string, unknown>) => void;
    },
    JSON.stringify([
      {
        id: "ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        apiKey: "ollama",
        models: [
          localModel("qwen4-35b-a3b-uncensored", true),
          localModel("llama3.2:3b", false),
        ],
      },
      {
        id: "llamacpp",
        baseUrl: "http://127.0.0.1:9931/v1",
        apiKey: "local",
        models: [localModel("qwen3-8b.gguf", true)],
      },
    ]),
  );
  return runtime;
}

it("attaches local compat flags per model so Pi keeps them through registerProvider", async () => {
  const runtime = await localRuntime();
  const defaultCompat = {
    supportsStore: false,
    supportsDeveloperRole: false,
    supportsReasoningEffort: false,
    supportsStrictMode: false,
    maxTokensField: "max_tokens",
  };
  const llamacpp = runtime.getModel("llamacpp", "qwen3-8b.gguf");
  expect(llamacpp?.compat).toEqual(defaultCompat);
  expect(getSupportedThinkingLevels(llamacpp!)).toEqual(["off"]);
  expect(runtime.getModel("ollama", "llama3.2:3b")?.compat).toEqual(
    defaultCompat,
  );
  const ollama = runtime.getModel("ollama", "qwen4-35b-a3b-uncensored");
  expect(ollama).toMatchObject({
    thinkingLevelMap: { off: "none", medium: false },
    compat: {
      ...defaultCompat,
      supportsReasoningEffort: true,
      thinkingFormat: "baseten",
    },
  });
  // false must not hide levels the way null does, or Pi would clamp Medium to another effort.
  expect(getSupportedThinkingLevels(ollama!)).toEqual([
    "off",
    "minimal",
    "low",
    "medium",
    "high",
  ]);
});

it("sends Ollama reasoning_effort none only for None, even on compaction's unhooked request (#4111)", async () => {
  const runtime = await localRuntime();
  // Compaction calls Pi's stream without before_provider_request, so check Pi's own payload.
  const payload = async (
    provider: string,
    id: string,
    reasoning?: "medium" | "high",
  ) => {
    let sent: Record<string, unknown> = {};
    await runtime
      .streamSimple(
        runtime.getModel(provider, id)!,
        { messages: [] },
        {
          apiKey: "local",
          ...(reasoning ? { reasoning } : {}),
          onPayload: (body) => {
            sent = body as Record<string, unknown>;
            throw new Error("captured");
          },
        },
      )
      .result();
    return sent;
  };
  expect(await payload("ollama", "qwen4-35b-a3b-uncensored")).toMatchObject({
    reasoning_effort: "none",
  });
  // Pi 1.x reads "ant-ling" as "deepseek" and sent "medium" here, failing compaction with HTTP 500 (#5151).
  expect(
    await payload("ollama", "qwen4-35b-a3b-uncensored", "medium"),
  ).not.toHaveProperty("reasoning_effort");
  expect(
    await payload("ollama", "qwen4-35b-a3b-uncensored", "high"),
  ).not.toHaveProperty("reasoning_effort");
  expect(await payload("ollama", "llama3.2:3b")).not.toHaveProperty(
    "reasoning_effort",
  );
  expect(await payload("llamacpp", "qwen3-8b.gguf")).not.toHaveProperty(
    "reasoning_effort",
  );

  const hooked = (provider: string, effort: string) => {
    const body: Record<string, unknown> = { reasoning_effort: effort };
    stripLocalReasoningEffort(body, { provider });
    return body;
  };
  expect(hooked("ollama", "none")).toEqual({ reasoning_effort: "none" });
  expect(hooked("ollama", "medium")).toEqual({});
  expect(hooked("lmstudio", "none")).toEqual({ reasoning_effort: "none" });
  expect(hooked("lm-studio", "medium")).toEqual({});
  expect(hooked("llamacpp", "none")).toEqual({});
});

function makeTestSkill(
  name: string,
  filePath: string,
  description: string,
  disableModelInvocation = false,
): Skill {
  return {
    name,
    description,
    filePath,
    baseDir: filePath.replace(/\/SKILL\.md$/u, ""),
    sourceInfo: {
      path: filePath,
      source: "local",
      scope: "user",
      origin: "top-level",
      baseDir: filePath.replace(/\/SKILL\.md$/u, ""),
    },
    disableModelInvocation,
  };
}

it("fits live Pi 0.86+ prompts against actual serialized size without charging hidden skills (#4372)", () => {
  const skills: Skill[] = [
    makeTestSkill(
      "hidden-global",
      "/app/global-skills/hidden/SKILL.md",
      "H".repeat(250),
      true,
    ),
    makeTestSkill(
      "user-0",
      "/home/u/.agents/skills/u0/SKILL.md",
      `Use "quotes" & <xml> ${"U".repeat(160)}`,
    ),
    makeTestSkill(
      "user-1",
      "/home/u/.agents/skills/u1/SKILL.md",
      `Use "quotes" & <xml> ${"U".repeat(160)}`,
    ),
    makeTestSkill(
      "project-0",
      "/repo/.agents/skills/p0/SKILL.md",
      `Project "rules" & 'checks' ${"P".repeat(140)}`,
    ),
    makeTestSkill(
      "global-0",
      "/app/global-skills/g0/SKILL.md",
      `Global "core" & <guide> ${"G".repeat(140)}`,
    ),
  ];
  const opts = {
    cwd: "/repo",
    customPrompt: "C".repeat(2_000),
    appendSystemPrompt: "A".repeat(500),
    sections: { custom: "S".repeat(500) },
    contextFiles: [
      { path: "/AGENTS.md", content: "Shared rules\n" },
      { path: "/repo/AGENTS.md", content: "Shared rules" },
    ],
    skills,
  };
  const render = () =>
    [
      opts.customPrompt,
      opts.appendSystemPrompt,
      `<custom>\n${opts.sections.custom}\n</custom>`,
      `<project_context>\n${opts.contextFiles.map((f) => `<project_instructions path="${f.path}">\n${f.content}\n</project_instructions>`).join("\n\n")}\n</project_context>`,
      opts.skills.some((s) => !s.disableModelInvocation)
        ? `<skills>\n${formatSkillsForPrompt(opts.skills).trim()}\n</skills>`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");
  const event = {
    get systemPrompt() {
      return render();
    },
    systemPromptOptions: opts,
  };
  // Budget = Math.floor(2400 * 1.8) = 4320 chars: fits non-skills (~3160) + wrapper (~320) + 2 visible skills.
  const result = fitLocalSystemPrompt(opts, { contextWindow: 2400 }, event);
  expect(result).toBeUndefined();
  expect(opts.contextFiles).toHaveLength(1);
  expect(event.systemPrompt.length).toBeLessThanOrEqual(Math.floor(2400 * 1.8));
  expect(opts.skills.map((s) => s.name)).toEqual([
    "global-0",
    "project-0",
    "hidden-global",
  ]);
});

it("returns a fitted systemPrompt on Pi 0.84-0.85 without mutating shared options (#4372)", () => {
  const skills: Skill[] = [
    makeTestSkill(
      "user-0",
      "/home/u/.agents/skills/u0/SKILL.md",
      `Desc "a" & 'b' ${"U".repeat(160)}`,
    ),
    makeTestSkill(
      "global-0",
      "/app/global-skills/g0/SKILL.md",
      `Global "core" ${"G".repeat(140)}`,
    ),
    makeTestSkill(
      "hidden-0",
      "/app/global-skills/h0/SKILL.md",
      "H".repeat(250),
      true,
    ),
  ];
  const opts = {
    cwd: "/repo",
    contextFiles: [
      { path: "/AGENTS.md", content: "Dup instructions" },
      { path: "/repo/AGENTS.md", content: "Dup instructions\n" },
    ],
    skills,
  };
  const basePrompt =
    "P".repeat(2_600) +
    "\n\n<project_context>\n\nProject-specific instructions and guidelines:\n\n" +
    opts.contextFiles
      .map(
        (f) =>
          `<project_instructions path="${f.path}">\n${f.content}\n</project_instructions>\n\n`,
      )
      .join("") +
    "</project_context>\n" +
    formatSkillsForPrompt(skills) +
    "\nCurrent working directory: /repo";

  // Small window fits deduped context + global-0 only, leaving shared opts untouched for model switches.
  const fitted = fitLocalSystemPrompt(
    opts,
    { contextWindow: 2000 },
    { systemPrompt: basePrompt, systemPromptOptions: opts },
  );
  expect(fitted?.systemPrompt.length).toBeLessThanOrEqual(
    Math.floor(2000 * 1.8),
  );
  expect(fitted?.systemPrompt.match(/<project_instructions /gu)).toHaveLength(
    1,
  );
  expect(fitted?.systemPrompt).toContain("<name>global-0</name>");
  expect(fitted?.systemPrompt).not.toContain("<name>user-0</name>");
  expect(opts.contextFiles).toHaveLength(2);
  expect(opts.skills).toHaveLength(3);

  // Tiny window drops the skills section and intro completely while keeping user context.
  const tiny = fitLocalSystemPrompt(
    opts,
    { contextWindow: 1500 },
    { systemPrompt: basePrompt, systemPromptOptions: opts },
  );
  expect(tiny?.systemPrompt).toContain("Dup instructions");
  expect(tiny?.systemPrompt).not.toContain("<available_skills>");
  expect(tiny?.systemPrompt).not.toContain("The following skills provide");
});

it("fits an earlier forced prompt on Pi 0.86+ while keeping its additions (#4372)", () => {
  const makeFixture = () => {
    const skills: Skill[] = [
      makeTestSkill(
        "user-0",
        "/home/u/.agents/skills/u0/SKILL.md",
        "U".repeat(220),
      ),
      makeTestSkill(
        "project-0",
        "/repo/.agents/skills/p0/SKILL.md",
        "P".repeat(220),
      ),
      makeTestSkill(
        "global-0",
        "/app/global-skills/g0/SKILL.md",
        "G".repeat(220),
      ),
      makeTestSkill(
        "hidden-0",
        "/app/global-skills/h0/SKILL.md",
        "H".repeat(220),
        true,
      ),
    ];
    const contextFiles = [
      { path: "/AGENTS.md", content: "Shared rules" },
      { path: "/repo/CLAUDE.md", content: "Shared rules\n" },
    ];
    const forced = [
      "P".repeat(2_000),
      `<project_context>\nProject-specific instructions and guidelines:\n\n${contextFiles
        .map(
          (f) =>
            `<project_instructions path="${f.path}">\n${f.content}\n</project_instructions>`,
        )
        .join("\n\n")}\n</project_context>`,
      `<skills>\n${formatSkillsForPrompt(skills).trim()}\n</skills>`,
      "<cwd>\n/repo\n</cwd>",
      "Earlier extension note.",
    ].join("\n\n");
    const opts = {
      cwd: "/repo",
      forceSystemPrompt: forced,
      contextFiles,
      skills,
    };
    const event = {
      get systemPrompt() {
        return opts.forceSystemPrompt;
      },
      systemPromptOptions: opts,
    };
    return { opts, event };
  };

  const partial = makeFixture();
  const fitted = fitLocalSystemPrompt(
    partial.opts,
    { contextWindow: 1850 },
    partial.event,
  );
  expect(fitted?.systemPrompt.length).toBeLessThanOrEqual(
    Math.floor(1850 * 1.8),
  );
  expect(fitted?.systemPrompt.match(/<project_instructions /gu)).toHaveLength(
    1,
  );
  expect(fitted?.systemPrompt).toContain("<name>global-0</name>");
  expect(fitted?.systemPrompt).toContain("<name>project-0</name>");
  expect(fitted?.systemPrompt).not.toContain("<name>user-0</name>");
  expect(fitted?.systemPrompt).toContain("Earlier extension note.");
  expect(partial.opts.contextFiles).toHaveLength(1);
  expect(partial.opts.skills.map((s) => s.name)).toEqual([
    "global-0",
    "project-0",
    "hidden-0",
  ]);

  const tiny = makeFixture();
  const dropped = fitLocalSystemPrompt(
    tiny.opts,
    { contextWindow: 1200 },
    tiny.event,
  );
  expect(dropped?.systemPrompt).toContain("Shared rules");
  expect(dropped?.systemPrompt).toContain("Earlier extension note.");
  expect(dropped?.systemPrompt).not.toContain("<skills>");
  expect(dropped?.systemPrompt).not.toContain("</skills>");
  expect(dropped?.systemPrompt).not.toContain("\n\n\n");
  expect(tiny.opts.skills.map((s) => s.name)).toEqual(["hidden-0"]);
});

it("keeps repeated skills intro text in user instructions when dropping all skills (#4372)", () => {
  const skills: Skill[] = [
    makeTestSkill(
      "user-0",
      "/home/u/.agents/skills/u0/SKILL.md",
      "U".repeat(300),
    ),
  ];
  const opts = { cwd: "/repo", contextFiles: [], skills };
  const userPrefix =
    "P".repeat(2_400) +
    "\n\nThe following skills provide specialized instructions for specific tasks.\n" +
    "User rule: never delete this line.";
  const basePrompt =
    userPrefix +
    formatSkillsForPrompt(skills) +
    "\nCurrent working directory: /repo";

  const tiny = fitLocalSystemPrompt(
    opts,
    { contextWindow: 1200 },
    { systemPrompt: basePrompt, systemPromptOptions: opts },
  );
  expect(tiny?.systemPrompt).toBe(
    `${userPrefix}\nCurrent working directory: /repo`,
  );
});

it("skips skill XML work when the prompt already fits (#4372)", () => {
  let descReads = 0;
  const skill = {
    name: "s0",
    filePath: "/repo/.agents/skills/s0/SKILL.md",
    get description() {
      descReads += 1;
      return "Short description";
    },
    disableModelInvocation: false,
  };
  const opts = { cwd: "/repo", skills: [skill] };
  fitLocalSystemPrompt(
    opts,
    { contextWindow: 8192 },
    {
      get systemPrompt() {
        return "Short prompt";
      },
      systemPromptOptions: opts,
    },
  );
  fitLocalSystemPrompt(
    opts,
    { contextWindow: 8192 },
    { systemPrompt: "Short prompt", systemPromptOptions: opts },
  );
  fitLocalSystemPrompt(
    { ...opts, forceSystemPrompt: "Short forced prompt" },
    { contextWindow: 8192 },
    {
      get systemPrompt() {
        return "Short forced prompt";
      },
    },
  );
  expect(descReads).toBe(0);
});

it("serializes fitLocalSystemPrompt into ROOM_PI_EXTENSION_SOURCE without bundler helpers (#4372)", () => {
  expect(ROOM_PI_EXTENSION_SOURCE).not.toMatch(/\b__name\s*\(/u);
  const start = ROOM_PI_EXTENSION_SOURCE.indexOf(
    "const fitLocalSystemPrompt = ",
  );
  const end = ROOM_PI_EXTENSION_SOURCE.indexOf("import { readFileSync");
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const fn = new Function(
    `${ROOM_PI_EXTENSION_SOURCE.slice(start, end)}; return fitLocalSystemPrompt;`,
  )() as typeof fitLocalSystemPrompt;
  const opts = {
    cwd: "/repo",
    skills: [
      makeTestSkill("u0", "/home/u/u0/SKILL.md", "U".repeat(300)),
      makeTestSkill("g0", "/app/global-skills/g0/SKILL.md", "G".repeat(300)),
    ],
  };
  fn(opts, { contextWindow: 2150 });
  expect(opts.skills.map((s) => s.name)).toEqual(["g0"]);
});

it("ignores a tools file that a parent Pi left in the env (#5718)", async () => {
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const file = join(mkdtempSync(join(tmpdir(), "room-pi-parent-")), "tools.json");
  writeFileSync(file, "[]");
  vi.stubEnv("PI_BB_TOOLS_FILE", file);
  expect(buildPiChildEnv({}).PI_BB_TOOLS_FILE).toBeUndefined();
  expect(buildPiChildEnv({ PI_BB_TOOLS_FILE: "own.json" }).PI_BB_TOOLS_FILE).toBe("own.json");
  await expect(loadExtension()).resolves.toBeDefined();
});

/** Runs the extension with a stub Pi: its hooks, the messages it sends, and its reports to the bridge. */
async function loadExtension() {
  const dir = mkdtempSync(join(tmpdir(), "room-pi-ext-"));
  const reports: Array<Record<string, unknown>> = [];
  (globalThis as Record<string, unknown>).__leafReports = reports;
  const { getCompactionSettings } = SettingsManager.prototype;
  onTestFinished(() => {
    SettingsManager.prototype.getCompactionSettings = getCompactionSettings;
    delete (globalThis as Record<string, unknown>).__leafReports;
    rmSync(dir, { recursive: true, force: true });
  });
  const extPath = join(dir, "ext.mjs");
  writeFileSync(
    extPath,
    ROOM_PI_EXTENSION_SOURCE.replace(
      "new Socket({ fd: BRIDGE_TO_CHILD_FD, readable: true, writable: false })",
      "{ on: () => undefined, unref: () => undefined }",
    ).replaceAll("writeLine(CHILD_TO_BRIDGE_FD, {", "globalThis.__leafReports.push({"),
  );
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const sent: unknown[] = [];
  const { default: register } = await import(extPath);
  register({
    registerProvider: () => undefined,
    registerTool: () => undefined,
    on: (name: string, fn: (...args: unknown[]) => unknown) => handlers.set(name, fn),
    sendMessage: async (message: unknown) => sent.push(message),
  });
  return { handlers, sent, reports };
}

it("keeps consecutiveLengthContinues capped across skipped length stops and resets on clean stop", async () => {
  const { handlers, sent, reports } = await loadExtension();
  const onAgentEnd = handlers.get("agent_end")!;
  const ctx = {
    model: { provider: "ollama", maxTokens: 16384 },
    hasPendingMessages: () => false,
    sessionManager: { getLeafId: () => "leaf" },
  };
  const fullLength = {
    messages: [
      {
        role: "assistant",
        stopReason: "length",
        usage: { output: 16384 },
        content: [{ type: "text", text: "partial" }],
      },
    ],
  };
  const clampedLength = {
    messages: [
      {
        role: "assistant",
        stopReason: "length",
        usage: { output: 200 },
        content: [{ type: "text", text: "overflowed" }],
      },
    ],
  };
  const cleanStop = {
    messages: [
      {
        role: "assistant",
        stopReason: "stop",
        usage: { output: 50 },
        content: [{ type: "text", text: "done" }],
      },
    ],
  };

  await onAgentEnd(fullLength, ctx);
  await onAgentEnd(fullLength, ctx);
  // Skipped context-clamped length stop must NOT reset the counter mid-turn.
  await onAgentEnd(clampedLength, ctx);
  await onAgentEnd(fullLength, ctx);
  expect(sent).toHaveLength(2);
  expect(reports.map((r) => r.continuing ?? false)).toEqual([
    true,
    true,
    false,
    false,
  ]);

  // A clean stop resets the cap for a subsequent turn.
  await onAgentEnd(cleanStop, ctx);
  await onAgentEnd(fullLength, ctx);
  expect(sent).toHaveLength(3);
});

it("shortens a local chat to fit the model (#4322)", async () => {
  const { handlers } = await loadExtension();
  const sizes = async (contextWindow: number | undefined, compaction = {}) => {
    await handlers.get("agent_end")!({}, { model: { provider: "llamacpp", contextWindow }, sessionManager: { getLeafId: () => null } });
    const { reserveTokens, keepRecentTokens } = SettingsManager.inMemory({ compaction }).getCompactionSettings();
    return [reserveTokens, keepRecentTokens];
  };
  expect(await sizes(16_384)).toEqual([4_096, 2_048]);
  expect(await sizes(16_384, { reserveTokens: 1, keepRecentTokens: 2 })).toEqual([1, 2]);
  expect(await sizes(65_536)).toEqual([16_384, 20_000]);
  expect(await sizes(undefined)).toEqual([16_384, 20_000]);
});

it.each([
  ["a failed reply", "error", false],
  ["a stopped reply", "aborted", false],
  ["a cut-off reply Pi will retry", "length", true],
])("never summarizes a message that only got %s", async (_name, stopReason, willRetry) => {
  const { handlers } = await loadExtension();
  const entry = (id: string, role: string, stopReason?: string) => ({ type: "message", id, message: { role, stopReason } });
  const before = [entry("task", "user"), entry("call", "assistant", "toolUse"), entry("result", "toolResult")];
  const paste = entry("paste", "user");
  const cut = (older: typeof before) => {
    const branchEntries = [...older, paste, entry("reply", "assistant", stopReason)];
    const preparation = { firstKeptEntryId: "reply", messagesToSummarize: older.map(({ message }) => message), turnPrefixMessages: [paste.message], isSplitTurn: true };
    const result = handlers.get("session_before_compact")!({ preparation, branchEntries, willRetry }, { model: { provider: "ollama" } });
    return { preparation, result };
  };
  const { preparation } = cut(before);
  expect(preparation).toEqual({ firstKeptEntryId: "paste", messagesToSummarize: before.map(({ message }) => message), turnPrefixMessages: [], isSplitTurn: false });
  // Nothing older to shorten: show the "too big" error instead.
  expect(cut([]).result).toEqual({ cancel: true });
});

it("retries once after a broken tool call, and without thinking after a reply that only thought", async () => {
  const { handlers } = await loadExtension();
  const ctx = { model: { provider: "ollama" }, sessionManager: { getLeafId: () => null } };
  const retried = () => {
    const broken = { role: "assistant", stopReason: "error", errorMessage: "500: error parsing tool call" };
    const { message } = handlers.get("message_end")!({ message: broken }, ctx) as { message: AssistantMessage };
    return isRetryableAssistantError(message);
  };
  expect([retried(), retried()]).toEqual([true, false]);
  handlers.get("message_end")!({ message: { role: "assistant", stopReason: "toolUse" } }, ctx);
  expect([retried(), retried()]).toEqual([true, false]);
  handlers.get("input")!();
  expect(retried()).toBe(true);

  const nextRequestAfter = async (reply: object) => {
    await handlers.get("agent_end")!({ messages: [{ role: "assistant", ...reply }] }, ctx);
    const payload = {};
    handlers.get("before_provider_request")!({ payload }, ctx);
    return payload;
  };
  expect(await nextRequestAfter({ stopReason: "length", content: [{ type: "thinking" }] })).toEqual({ reasoning_effort: "none" });
  expect(await nextRequestAfter({ stopReason: "stop" })).toEqual({});
});

it("sends a chat-only model no tools and tells it so", async () => {
  const { handlers } = await loadExtension();
  const ctx = { model: { provider: "ollama", tools: false } };
  const payload = { tools: [{}], tool_choice: "auto" };
  handlers.get("before_provider_request")!({ payload }, ctx);
  expect(payload).toEqual({});
  expect(handlers.get("before_agent_start")!({}, ctx)).toEqual({ systemPrompt: expect.stringContaining("no tools") });
});

it("trims oversized local compaction inputs to fit a smaller context window (#4372)", () => {
  const bigUser = { role: "user", content: [{ type: "text", text: "u".repeat(12_000) }] };
  const bigTool = {
    role: "assistant",
    content: [{ type: "toolCall", name: "write", arguments: { content: "x".repeat(20_000) } }],
  };
  const recent = { role: "user", content: [{ type: "text", text: "keep-me" }] };
  const prep = {
    messagesToSummarize: [bigUser, bigTool, recent],
    turnPrefixMessages: [{ role: "user", content: "p".repeat(25_000) }],
    isSplitTurn: true,
    previousSummary: "s".repeat(10_000),
  };
  fitLocalCompaction(prep, { provider: "llamacpp", contextWindow: 8_192 });
  // Drops/truncates oldest without mutating original message objects, keeps recent message.
  expect(bigUser.content[0]!.text).toHaveLength(12_000);
  expect(bigTool.content[0]!.arguments.content).toHaveLength(20_000);
  expect(JSON.stringify(prep.messagesToSummarize)).toContain("keep-me");
  expect(JSON.stringify(prep.messagesToSummarize).length).toBeLessThan(20_000);
  expect(JSON.stringify(prep.turnPrefixMessages).length).toBeLessThan(20_000);
  expect(prep.previousSummary.length).toBeLessThan(5_000);

  // Non-local models and already-small local compactions are left untouched.
  const untouched = [recent];
  const cloudPrep = { messagesToSummarize: untouched, turnPrefixMessages: [], isSplitTurn: false };
  fitLocalCompaction(cloudPrep, { provider: "anthropic", contextWindow: 8_192 });
  expect(cloudPrep.messagesToSummarize).toBe(untouched);
  fitLocalCompaction(cloudPrep, { provider: "llamacpp", contextWindow: 8_192 });
  expect(cloudPrep.messagesToSummarize).toBe(untouched);
});

it("only trims local compaction on a reduced window or overflow recovery, and clears after compact (#4372)", async () => {
  const prevEnv = process.env.ROOM_PI_LOCAL_PROVIDERS;
  process.env.ROOM_PI_LOCAL_PROVIDERS = JSON.stringify([
    {
      id: "llamacpp",
      baseUrl: "http://127.0.0.1:9931/v1",
      apiKey: "llamacpp",
      models: [{ id: "qwen.gguf", name: "qwen.gguf", contextWindow: 8_192, maxTokens: 4_096, windowReduced: true }],
    },
    {
      id: "ollama",
      baseUrl: "http://127.0.0.1:11434/v1",
      apiKey: "ollama",
      models: [{ id: "llama3", name: "llama3", contextWindow: 32_768, maxTokens: 16_384 }],
    },
  ]);
  try {
    const { handlers } = await loadExtension();
    const onBefore = handlers.get("session_before_compact")!;
    const onCompact = handlers.get("session_compact")!;
    const bigMessages = () => [
      { role: "user", content: [{ type: "text", text: "ORIGINAL " + "a".repeat(40_000) }] },
      { role: "assistant", content: [{ type: "text", text: "b".repeat(45_000) }] },
    ];

    // Unchanged 32K Ollama chat on threshold/manual compaction keeps all messages intact.
    const ollamaThreshold = { firstKeptEntryId: "k", messagesToSummarize: bigMessages(), turnPrefixMessages: [], isSplitTurn: false };
    onBefore({ preparation: ollamaThreshold, branchEntries: [], reason: "threshold", willRetry: false }, { model: { provider: "ollama", id: "llama3", contextWindow: 32_768 } });
    expect(JSON.stringify(ollamaThreshold.messagesToSummarize)).toContain("ORIGINAL");

    // Actual overflow recovery trims even without windowReduced.
    const ollamaOverflow = { firstKeptEntryId: "k", messagesToSummarize: bigMessages(), turnPrefixMessages: [], isSplitTurn: false };
    onBefore({ preparation: ollamaOverflow, branchEntries: [], reason: "overflow", willRetry: true }, { model: { provider: "ollama", id: "llama3", contextWindow: 8_192 } });
    expect(JSON.stringify(ollamaOverflow.messagesToSummarize).length).toBeLessThan(20_000);

    // Reduced-window llama.cpp trims before its first compaction, then clears the one-shot flag.
    const llamaReduced = { firstKeptEntryId: "k", messagesToSummarize: bigMessages(), turnPrefixMessages: [], isSplitTurn: false };
    const llamaCtx = { model: { provider: "llamacpp", id: "qwen.gguf", contextWindow: 8_192 } };
    onBefore({ preparation: llamaReduced, branchEntries: [], reason: "manual", willRetry: false }, llamaCtx);
    expect(JSON.stringify(llamaReduced.messagesToSummarize).length).toBeLessThan(20_000);
    onCompact({}, llamaCtx);

    // Subsequent normal compaction at 8K is not trimmed on manual/threshold.
    const llamaAfter = { firstKeptEntryId: "k", messagesToSummarize: bigMessages(), turnPrefixMessages: [], isSplitTurn: false };
    onBefore({ preparation: llamaAfter, branchEntries: [], reason: "threshold", willRetry: false }, llamaCtx);
    expect(JSON.stringify(llamaAfter.messagesToSummarize)).toContain("ORIGINAL");
  } finally {
    if (prevEnv === undefined) delete process.env.ROOM_PI_LOCAL_PROVIDERS;
    else process.env.ROOM_PI_LOCAL_PROVIDERS = prevEnv;
  }
});
