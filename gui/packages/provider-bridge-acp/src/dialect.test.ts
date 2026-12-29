import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ANTIGRAVITY_ACP_DIALECT,
  CURSOR_ACP_DIALECT,
  GENERIC_ACP_DIALECT,
  GROK_ACP_DIALECT,
  HERMES_ACP_DIALECT,
  KIMI_ACP_DIALECT,
  OMP_ACP_DIALECT,
  OPENCODE_ACP_DIALECT,
  resolveAcpDialect,
} from "./dialect.js";
import { OPENCLAW_ACP_DIALECT } from "./openclaw.js";
import type { AcpToolCallUpdateEvent } from "./wire.js";

describe("resolveAcpDialect", () => {
  it("takes the dialect the registration named", () => {
    expect(
      resolveAcpDialect({ dialectId: "grok", command: "/opt/wrappers/agent" }),
    ).toBe(GROK_ACP_DIALECT);
    expect(resolveAcpDialect({ dialectId: "cursor", command: "node" })).toBe(
      CURSOR_ACP_DIALECT,
    );
    expect(resolveAcpDialect({ dialectId: "opencode", command: "node" })).toBe(
      OPENCODE_ACP_DIALECT,
    );
    // On Windows the bridge launches Kimi by its full path (#1721).
    expect(
      resolveAcpDialect({
        dialectId: "kimi",
        command: "C:\\Users\\me\\.kimi-code\\bin\\kimi.exe",
      }),
    ).toBe(KIMI_ACP_DIALECT);
  });

  it("falls back to the launch executable's base name", () => {
    expect(resolveAcpDialect({ command: "grok" })).toBe(GROK_ACP_DIALECT);
    expect(resolveAcpDialect({ command: "/usr/local/bin/grok" })).toBe(
      GROK_ACP_DIALECT,
    );
    expect(resolveAcpDialect({ command: "cursor-agent" })).toBe(
      CURSOR_ACP_DIALECT,
    );
    expect(resolveAcpDialect({ command: "/opt/homebrew/bin/omp" })).toBe(
      OMP_ACP_DIALECT,
    );
    expect(resolveAcpDialect({ command: "/usr/local/bin/opencode" })).toBe(
      OPENCODE_ACP_DIALECT,
    );
    // The shipped acp-kimi launches `kimi`; its empty end_turn is a failed model request (#1721).
    expect(resolveAcpDialect({ command: "kimi" })).toBe(KIMI_ACP_DIALECT);
  });

  it("is generic for a dialect id it does not ship", () => {
    expect(
      resolveAcpDialect({ dialectId: "amp", command: "cursor-agent" }),
    ).toBe(GENERIC_ACP_DIALECT);
  });

  it("gives an unknown agent the generic dialect, which answers nothing", () => {
    const dialect = resolveAcpDialect({ command: "amp" });
    expect(dialect).toBe(GENERIC_ACP_DIALECT);
    expect(dialect.toolIdentity).toBeUndefined();
    expect(dialect.classifyToolCall).toBeUndefined();
    expect(dialect.commandResult).toBeUndefined();
    expect(dialect.normalizeCommandEvent).toBeUndefined();
    expect(dialect.handleClientRequest).toBeUndefined();
  });
});

describe("opencode dialect", () => {
  it("merges OPENCODE_CONFIG_CONTENT permission env into the launch config", () => {
    const merged = OPENCODE_ACP_DIALECT.mergePermissionEnv?.(
      {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          provider: { cloudroom: { models: {} } },
          default_agent: "build",
        }),
        OTHER: "kept",
      },
      {
        OPENCODE_CONFIG_CONTENT: '{"default_agent":"plan"}',
        FAKE_ACP_GATE: "plan",
      },
    );

    expect(merged).toEqual({
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        provider: { cloudroom: { models: {} } },
        default_agent: "plan",
      }),
      FAKE_ACP_GATE: "plan",
      OTHER: "kept",
    });
  });

  it("keeps normal permission env precedence and falls back for non-object config content", () => {
    const merge = OPENCODE_ACP_DIALECT.mergePermissionEnv;
    if (merge === undefined) throw new Error("expected a merge hook");

    expect(
      merge({ FAKE_ACP_GATE: "configured" }, { FAKE_ACP_GATE: "mode" }),
    ).toEqual({ FAKE_ACP_GATE: "mode" });
    expect(
      merge(
        { OPENCODE_CONFIG_CONTENT: "not json", OTHER: "kept" },
        { OPENCODE_CONFIG_CONTENT: '{"default_agent":"plan"}' },
      ),
    ).toEqual({
      OPENCODE_CONFIG_CONTENT: '{"default_agent":"plan"}',
      OTHER: "kept",
    });
    expect(
      merge(
        { OPENCODE_CONFIG_CONTENT: "[1]" },
        { OPENCODE_CONFIG_CONTENT: '{"default_agent":"plan"}' },
      ),
    ).toEqual({ OPENCODE_CONFIG_CONTENT: '{"default_agent":"plan"}' });
    expect(
      merge({ OPENCODE_CONFIG_CONTENT: '{"provider":{"cloudroom":{}}}' }, {}),
    ).toEqual({
      OPENCODE_CONFIG_CONTENT: '{"provider":{"cloudroom":{}}}',
    });
    expect(
      merge({}, { OPENCODE_CONFIG_CONTENT: '{"default_agent":"plan"}' }),
    ).toEqual({ OPENCODE_CONFIG_CONTENT: '{"default_agent":"plan"}' });
  });
});

const toolCall = (fields: Partial<AcpToolCallUpdateEvent>) =>
  ({
    sessionUpdate: "tool_call",
    toolCallId: "call-1",
    ...fields,
  }) as AcpToolCallUpdateEvent;

describe("hermes dialect", () => {
  it("resolves by name or the hermes executable", () => {
    expect(resolveAcpDialect({ dialectId: "hermes", command: "node" })).toBe(
      HERMES_ACP_DIALECT,
    );
    expect(resolveAcpDialect({ command: "/home/me/.local/bin/hermes" })).toBe(
      HERMES_ACP_DIALECT,
    );
  });

  it("reads the default model from the launch's own profile", () => {
    expect(HERMES_ACP_DIALECT.defaultModelArgs?.(["acp"])).toEqual([
      "config",
      "get",
      "model",
    ]);
    expect(
      HERMES_ACP_DIALECT.defaultModelArgs?.(["--profile", "work", "acp"]),
    ).toEqual(["--profile", "work", "config", "get", "model"]);
    expect(HERMES_ACP_DIALECT.defaultModelArgs?.(["serve"])).toBeUndefined();
  });

  it("reads both config forms of the default model, and nothing else", () => {
    const read = HERMES_ACP_DIALECT.defaultModelName!;
    expect(read("default: anthropic/claude-opus-4.6\nprovider: auto\n")).toBe(
      "anthropic/claude-opus-4.6",
    );
    expect(read('"some-model"\n')).toBe("some-model");
    expect(read("default: only-default\n")).toBe("only-default");
    expect(read("provider: auto\nbase_url: https://x\n")).toBeUndefined();
    expect(read("Config key not set: model\n")).toBeUndefined();
    expect(read("")).toBeUndefined();
    expect(read("null\n")).toBeUndefined();
    expect(read("{}\n")).toBeUndefined();
    expect(read("default: null\nprovider: auto\n")).toBeUndefined();
  });
});

describe("openclaw dialect", () => {
  // #3193: a Gateway before 2026.8.1 refuses `cwd` and `permissionMode`. Older CLIs print that on stderr, newer ones
  // as JSON.
  const refusal = (method: string, field: string) =>
    `invalid sessions.${method} params: at root: unexpected property '${field}'`;
  it.skipIf(process.platform === "win32").each([
    {
      via: "JSON",
      reply: JSON.stringify({
        ok: false,
        error: { message: refusal("create", "cwd") },
      }),
      stream: "",
      method: "create",
    },
    {
      via: "stderr",
      reply: `Gateway call failed: GatewayClientRequestError: ${refusal("create", "cwd")}`,
      stream: ">&2",
      method: "create",
    },
    {
      via: "a resume",
      reply: JSON.stringify({
        ok: false,
        error: { message: refusal("patch", "permissionMode") },
      }),
      stream: "",
      method: "patch",
      resumeId: "agent:main:cloudroom-1",
    },
  ])(
    "asks for an update when the Gateway refuses the folder ($via), without a retry",
    async ({ reply, stream, method, resumeId }) => {
      const dir = await mkdtemp(path.join(tmpdir(), "bb-acp-openclaw-"));
      try {
        const command = path.join(dir, "openclaw");
        await writeFile(
          command,
          `#!/bin/sh\necho "$3" >> "$0.log"\ncat ${stream} <<'EOF'\n${reply}\nEOF\nexit 1\n`,
        );
        await chmod(command, 0o755);
        await expect(
          OPENCLAW_ACP_DIALECT.openSession!({
            command,
            env: process.env,
            cwd: dir,
            fullAccess: false,
            resumeId,
          }),
        ).rejects.toThrow("OpenClaw's Gateway is too old");
        expect(await readFile(`${command}.log`, "utf8")).toBe(
          `sessions.${method}\n`,
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  // 2026.8.x takes the folder, access and effort, but not displayName; a model may refuse the effort. A CLI that
  // exits without an answer refused nothing, though Node's error echoes every field it was sent.
  const effort = `thinkingLevel "high" is not supported for openai/gpt-5 (use off|low)`;
  const title = refusal("create", "displayName");
  it.skipIf(process.platform === "win32").each([
    {
      via: "JSON",
      field: "displayName",
      stream: "",
      reply: JSON.stringify({ ok: false, error: { message: title } }),
    },
    {
      via: "stderr",
      field: "displayName",
      stream: ">&2",
      reply: `Gateway call failed: GatewayClientRequestError: ${title}`,
    },
    {
      via: "effort",
      field: "thinkingLevel",
      stream: "",
      reply: JSON.stringify({ ok: false, error: { message: effort } }),
    },
    { via: "a silent exit", field: "displayName", stream: "", reply: "" },
  ])(
    "retries without a field only when the Gateway refuses it ($via)",
    async ({ field, stream, reply }) => {
      const dir = await mkdtemp(path.join(tmpdir(), "bb-acp-openclaw-"));
      try {
        const command = path.join(dir, "openclaw");
        await writeFile(
          command,
          `#!/bin/sh\necho "$6" >> "$0.log"\ncase "$6" in *${field}*) cat ${stream} <<'EOF'\n${reply}\nEOF\nexit 1;; esac\necho '{"ok":true,"resolved":{"modelProvider":"openai","model":"gpt-5"}}'\n`,
        );
        await chmod(command, 0o755);
        const opened = await OPENCLAW_ACP_DIALECT.openSession!({
          command,
          env: process.env,
          cwd: dir,
          fullAccess: false,
          model: "openai/gpt-5",
          reasoningLevel: "high",
        }).then(
          () => true,
          (error: Error) => error.message,
        );
        const calls = (await readFile(`${command}.log`, "utf8"))
          .trim()
          .split("\n");
        if (reply === "") {
          expect(opened).toMatch(/^OpenClaw could not start the session: /);
          expect(calls).toHaveLength(1);
          return;
        }
        expect(opened).toBe(true);
        expect(calls).toHaveLength(2);
        const retry = JSON.parse(calls[1]!);
        expect(retry).toMatchObject({ cwd: dir, permissionMode: "guarded" });
        expect(retry).not.toHaveProperty(field);
        expect(retry.thinkingLevel).toBe(
          field === "thinkingLevel" ? undefined : "high",
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("omp command results", () => {
  const result = (fields: Partial<AcpToolCallUpdateEvent>) =>
    OMP_ACP_DIALECT.commandResult?.(
      toolCall({
        kind: "execute",
        status: "completed",
        rawInput: { command: "command" },
        ...fields,
      }),
    );

  it("preserves omp's reported non-zero exit code", () => {
    expect(
      result({
        status: "failed",
        rawOutput: {
          content: [
            {
              type: "text",
              text: "bad\n\nWall time: 0.50 seconds\n\nCommand exited with code 7",
            },
          ],
          details: { exitCode: 7, wallTimeMs: 500 },
        },
      }),
    ).toEqual({ exitCode: 7, output: "bad" });
  });

  it("does not remove suffix text that its structured details do not prove", () => {
    const output =
      "literal\n\nWall time: 1.24 seconds\n\nCommand exited with code 8";
    expect(
      result({
        status: "failed",
        rawOutput: {
          content: [{ type: "text", text: output }],
          details: { exitCode: 7, wallTimeMs: 1_250 },
        },
      }),
    ).toEqual({ exitCode: 7, output });
  });

  it("does not infer zero for a timeout or signal", () => {
    expect(
      result({
        status: "failed",
        rawOutput: {
          content: [
            {
              type: "text",
              text: "partial\n\nWall time: 1.00 seconds\n\n[Command timed out after 1 seconds]",
            },
          ],
          details: { timedOut: true, wallTimeMs: 1_000 },
        },
      }),
    ).toEqual({
      output:
        "partial\n\nWall time: 1.00 seconds\n\n[Command timed out after 1 seconds]",
    });

    expect(
      result({
        rawOutput: {
          content: [
            { type: "text", text: "killed\n\nWall time: 0.25 seconds" },
          ],
          details: { signal: "SIGTERM", wallTimeMs: 250 },
        },
      }),
    ).toEqual({ output: "killed" });
  });

  it.each<Partial<AcpToolCallUpdateEvent>>([
    {
      kind: "other",
      rawOutput: {
        content: [{ type: "text", text: "hello\n\nWall time: 0.25 seconds" }],
        details: { wallTimeMs: 250 },
      },
    },
    {
      rawInput: { cells: [{ code: "1 + 1" }] },
      rawOutput: {
        content: [{ type: "text", text: "2\n\nWall time: 0.25 seconds" }],
        details: { wallTimeMs: 250 },
      },
    },
    {
      rawOutput: {
        content: [{ type: "text", text: "hello" }],
        details: { timeoutSeconds: 10 },
      },
    },
    {
      rawOutput: {
        content: [{ type: "text", text: "hello\n\nWall time: 0.25 seconds" }],
        details: { wallTimeMs: 250 },
        exit_code: 9,
      },
    },
  ])(
    "leaves a result without the foreground Bash proof to generic ACP",
    (fields) => {
      expect(result(fields)).toBeUndefined();
    },
  );
});

// #3995: agy's quota notice says when it resets, in its own duration format.
it.each([
  [
    "Individual quota reached. Please upgrade your subscription to increase your limits.\nResets in 93h21m5s.",
    336_065_000,
  ],
  ["Third-party quota reached. Resets in 1h 24m.", 5_040_000],
  ["Individual quota reached. Resets in 5.", null],
  ["Individual quota reached.", null],
  ["Verification Required", null],
])("reads when Antigravity's notice %j resets", (reply, resetsInMs) => {
  expect(ANTIGRAVITY_ACP_DIALECT.limitError?.(reply)).toEqual({ resetsInMs });
});

describe("omp limit errors (#3217, F#7528)", () => {
  const anthropic = `429 {"type":"error","error":{"type":"rate_limit_error","message":"Please try again later."}}`;
  const codexLimit =
    "Codex error event: The usage limit has been reached (code=usage_limit_reached)";
  it.each([
    [`${anthropic} retry-after-ms=1087000\n`, { resetsInMs: 1_087_000 }],
    [anthropic, { resetsInMs: null }],
    ["429 status code (no body)", { resetsInMs: null }],
    [
      "429 Rate limit reached for gpt-6 retry-after-ms=20000",
      { resetsInMs: 20_000 },
    ],
    ["429 Too Many Requests", undefined],
    [`${anthropic} is what Anthropic sends at its limit.`, undefined],
    [`Anthropic sent ${anthropic}`, undefined],
    [codexLimit, { resetsInMs: null }],
    [`${codexLimit} retry-after-ms=60000`, { resetsInMs: 60_000 }],
    [
      "Codex response failed: The usage limit has been reached (code=usage_limit_reached, status=failed) retry-after-ms=1500",
      { resetsInMs: 1_500 },
    ],
    [`${codexLimit} is what omp shows at the limit.`, undefined],
    ["Codex error event: Bad request (code=invalid_request)", undefined],
  ])("reads %j as %o", (reply, expected) => {
    expect(OMP_ACP_DIALECT.limitError?.(reply)).toEqual(expected);
  });

  it("stops holding a Codex-prefixed reply once it spans lines", () => {
    expect(
      OMP_ACP_DIALECT.mayBeLimitNotice?.(`${codexLimit}\nmeans you are out`),
    ).toBe(false);
  });
});

describe("OpenCode command results", () => {
  const normalize = (rawOutput: unknown) =>
    OPENCODE_ACP_DIALECT.normalizeCommandEvent?.(toolCall({ rawOutput }))
      .rawOutput;

  it("normalizes the recorded output and metadata envelope", () => {
    expect(
      normalize({
        output: "ok\n",
        metadata: { exit: 0, output: "ok\n", truncated: false },
      }),
    ).toEqual({
      output: "ok\n",
      metadata: { exit: 0, output: "ok\n", truncated: false },
      stdout: "ok\n",
      exitCode: 0,
    });
  });

  it("falls back to metadata.output when top-level output is not text", () => {
    expect(
      normalize({
        output: [{ type: "text", text: "structured" }],
        metadata: { exit: 17, output: "failed\n", truncated: false },
      }),
    ).toEqual({
      output: [{ type: "text", text: "structured" }],
      metadata: { exit: 17, output: "failed\n", truncated: false },
      stdout: "failed\n",
      exitCode: 17,
    });
  });

  it("does not replace shared ACP result shapes", () => {
    const rawOutput = {
      exit_code: 7,
      stdout: "stdout\n",
      stderr: "stderr\n",
      output_for_prompt: "prompt output\n",
      output: "OpenCode output\n",
      metadata: { exit: 0, output: "OpenCode metadata output\n" },
    };
    expect(normalize(rawOutput)).toEqual(rawOutput);
  });
});

describe("grok sub-agents", () => {
  it("maps a spawn_subagent call to a delegation", () => {
    expect(
      GROK_ACP_DIALECT.classifyToolCall?.(
        toolCall({
          title: "spawn_subagent",
          rawInput: {
            description: "Audit the config loader",
            subagent_type: "explore",
          },
          _meta: { "x.ai/tool": { name: "spawn_subagent", kind: "other" } },
        }),
      ),
    ).toEqual({
      item: {
        type: "delegation",
        childRef: "call-1",
        label: "Audit the config loader",
        background: false,
      },
      presentation: {
        label: { pending: "Running subagent", completed: "Subagent finished" },
        icon: { glyph: "UserRound" },
        title: "Audit the config loader",
        detail: "explore",
      },
    });
  });

  it("leaves every other grok tool to the shared classifier", () => {
    expect(
      GROK_ACP_DIALECT.classifyToolCall?.(
        toolCall({
          title: "run_terminal_command",
          _meta: { "x.ai/tool": { name: "run_terminal_command" } },
        }),
      ),
    ).toBeUndefined();
  });
});

describe("cursor sub-agents", () => {
  it("maps a task tool call to a delegation from its rawInput tool name", () => {
    expect(
      CURSOR_ACP_DIALECT.classifyToolCall?.(
        toolCall({
          title: "Task: Subagent task",
          kind: "other",
          rawInput: { _toolName: "task" },
        }),
      ),
    ).toMatchObject({
      item: { type: "delegation", childRef: "call-1", background: false },
      presentation: { icon: { glyph: "UserRound" } },
    });
  });

  it("acknowledges cursor/task and reports the sub-agent it names", () => {
    expect(
      CURSOR_ACP_DIALECT.handleClientRequest?.("cursor/task", {
        toolCallId: "call-1",
        description: "Read README first line",
        prompt: "Read the file README.md…",
        subagentType: { custom: { unspecified: {} } },
        model: "default",
        agentId: "78d1cd3b-94d2-4c87-82a2-c83fe54712f1",
        durationMs: 4764,
      }),
    ).toEqual({
      result: {},
      delegation: {
        toolCallId: "call-1",
        childRef: "78d1cd3b-94d2-4c87-82a2-c83fe54712f1",
        label: "Read README first line",
        detail: "model default",
      },
    });
  });

  it("still acknowledges a cursor/task it cannot read, and claims nothing else", () => {
    expect(
      CURSOR_ACP_DIALECT.handleClientRequest?.("cursor/task", { nope: true }),
    ).toEqual({ result: {} });
    expect(
      CURSOR_ACP_DIALECT.handleClientRequest?.("cursor/other", {}),
    ).toBeUndefined();
  });
});

describe("grok dialect", () => {
  const identity = (meta: unknown) =>
    GROK_ACP_DIALECT.toolIdentity?.({
      sessionUpdate: "tool_call",
      toolCallId: "call-1",
      _meta: meta,
    } as Parameters<NonNullable<typeof GROK_ACP_DIALECT.toolIdentity>>[0]);

  it("reads the tool name and kind from x.ai/tool", () => {
    expect(
      identity({
        "x.ai/tool": {
          version: 1,
          name: "run_terminal_command",
          kind: "execute",
          namespace: "grok_build",
        },
      }),
    ).toEqual({ name: "run_terminal_command", kind: "execute" });
  });

  it("ignores a kind outside the ACP vocabulary and a missing _meta", () => {
    expect(
      identity({ "x.ai/tool": { name: "deploy_thing", kind: "deploy" } }),
    ).toEqual({ name: "deploy_thing" });
    expect(identity(undefined)).toBeUndefined();
    expect(identity({ "other.vendor/tool": { name: "x" } })).toBeUndefined();
  });
});

describe("hermes dialect", () => {
  it("resolves by dialectId or hermes binary name", () => {
    expect(resolveAcpDialect({ dialectId: "hermes", command: "node" })).toBe(
      HERMES_ACP_DIALECT,
    );
    expect(resolveAcpDialect({ command: "/usr/local/bin/hermes" })).toBe(
      HERMES_ACP_DIALECT,
    );
    expect(HERMES_ACP_DIALECT.switchesModelInPlace).toBe(true);
  });

  it("formats known Hermes gateway and startup errors clearly", () => {
    expect(
      HERMES_ACP_DIALECT.startError?.(
        "Internal error: Gateway draining: update_paused",
        "hermes",
      ),
    ).toContain("updating its background gateway");
    expect(
      HERMES_ACP_DIALECT.startError?.(
        "ModuleNotFoundError: No module named 'anthropic'",
        "hermes",
      ),
    ).toContain("hermes pm install --extra anthropic");
    expect(
      HERMES_ACP_DIALECT.startError?.(
        'Model "custom:x" rejected: Permission denied',
        "hermes",
      ),
    ).toBeUndefined();
    // A listed model Hermes can't resolve: name the sign-in command, never the list of every offered model.
    const unresolved = HERMES_ACP_DIALECT.startError?.(
      'Model "nous:anthropic/claude-opus-5.5" rejected: Internal error: model_resolution_failed. This session offers: nous:anthropic/claude-fable-5.2, nous:anthropic/claude-opus-5.5.',
      "hermes",
    );
    expect(unresolved).toContain("Run 'hermes auth add nous' in a terminal");
    expect(unresolved).not.toContain("claude-fable-5.2");
    // Points at Hermes's own log on every OS, never at credits (#3181).
    const failed = HERMES_ACP_DIALECT.formatTurnError?.(
      "Internal error: admitted_turn_failed",
    );
    expect(failed).toContain("Run 'hermes logs errors'");
    expect(failed).not.toMatch(/~\/\.hermes|credit/i);
    expect(
      HERMES_ACP_DIALECT.formatTurnError?.(
        "Internal error: Gateway disconnected; turn outcome is unknown.",
      ),
    ).toContain("Your session is kept");
    expect(
      HERMES_ACP_DIALECT.formatTurnError?.("Internal error: acp_content_invalid"),
    ).toContain("attachment format or size");
  });

  it("replaces a held Hermes diagnostic only on its matching turn failure", () => {
    const notice = HERMES_ACP_DIALECT.failureNotice!;
    const turnFailed = { code: -32603, message: "Internal error: admitted_turn_failed", httpStatus: undefined };
    const billing = "Billing or credits exhausted: add credits at your provider.";
    // While streaming (no error yet), a recognized diagnostic is held.
    expect(notice(billing)).toBeDefined();
    expect(notice("Here is the billing summary you asked for.")).toBeUndefined();
    expect(notice(billing, turnFailed)).toContain("billing or credit limit");
    // A different RPC failure never swaps in the diagnostic.
    expect(notice(billing, { code: -32000, message: "Internal error: admitted_turn_failed", httpStatus: undefined })).toBeUndefined();
    expect(notice(billing, { ...turnFailed, message: "Internal error: other" })).toBeUndefined();
    // The provider's HTTP status wins over reply text.
    expect(notice("", { ...turnFailed, httpStatus: 401 })).toContain("rejected your login");
    expect(notice("", { ...turnFailed, httpStatus: 503 })).toContain("failed to answer");
    expect(notice("", turnFailed)).toBeUndefined();
  });
});
