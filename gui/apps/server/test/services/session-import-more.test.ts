import Database from "better-sqlite3";
import fs, { existsSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { zstdCompressSync } from "node:zlib";
import { applyThreadLifecycleEvent, createRemoteProject, getEnvironment, getProject, getThread, listEvents, listProjectSourcesByProjectIds } from "@cloudroom/db";
import { turnScope } from "@cloudroom/domain";
import { groupHostDaemonEvents, type HostDaemonEventEnvelope } from "@cloudroom/host-daemon-contract";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { importConductorExport, importNativeSessions, listConductorExport, listNativeSessions, movedClaudeFolder, stripWindowsVerbatimPrefix, type LeftOut } from "../../src/services/cloudroom/session-import.js";
import { antigravitySessions } from "../../src/services/cloudroom/session-import-agents.js";
import { resolveDeferredFirstTurnContext } from "../../src/services/threads/deferred-first-turn-context.js";
import { editThreadMessage } from "../../src/services/threads/thread-edit-message.js";
import { getLastExecutionOptions } from "../../src/services/threads/thread-events.js";
import { nativeForkPoint, pendingImportFork } from "../../src/services/threads/thread-fork-history.js";
import { switchThreadHarness } from "../../src/services/threads/thread-harness-switch.js";
import { sendThreadMessage } from "../../src/services/threads/thread-send.js";
import { pendingHarnessSwitchSeed, threadMessages } from "../../src/services/threads/thread-transcript.js";
import { internalAuthHeaders, reportQueuedCommandSuccess, waitForQueuedCommand } from "../helpers/commands.js";
import { registerHostRpcResponder } from "../helpers/host-rpc.js";
import { textInput } from "../helpers/prompt-input.js";
import { seedHostSession, seedThreadFixture, seedTurnStarted } from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

function stubHome(home: string) {
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
}

beforeEach(async () => {
  const home = await mkdtemp(join(tmpdir(), "import-home-"));
  stubHome(home);
  for (const name of ["ANTIGRAVITY_CLI_DIR", "OPENCODE_DATA_DIR", "OPENCODE_DB", "CURSOR_USER_DIR", "CURSOR_CONFIG_DIR", "CONDUCTOR_APP_DIR"]) {
    vi.stubEnv(name, join(home, name));
  }
});
afterEach(() => vi.unstubAllEnvs());

async function fixtures() {
  const root = await mkdtemp(join(tmpdir(), "import-more-"));
  const project = join(root, "project");
  const piDir = join(root, "pi", "sessions", "--project--");
  for (const dir of [project, piDir, join(root, "hermes"), join(root, "hermes-project"), join(root, "claude-project"), join(root, "claude", "projects", "-claude-project")]) {
    await mkdir(dir, { recursive: true });
  }
  for (const [name, value] of [["PI_CODING_AGENT_DIR", "pi"], ["ROOM_PI_BRIDGE_SESSION_DIR", "pi-bridge"], ["HERMES_HOME", "hermes"], ["CLAUDE_CONFIG_DIR", "claude"], ["CODEX_HOME", "codex"], ["T3CODE_HOME", "t3"]]) {
    vi.stubEnv(name!, join(root, value!));
  }
  const at = (second: number) => `2026-10-01T10:00:0${second}.000Z`;
  await writeFile(join(piDir, "2026-10-01_pi-1.jsonl"), [
    { type: "session", version: 3, id: "pi-1", timestamp: at(0), cwd: project },
    { type: "message", id: "a1", parentId: null, timestamp: at(1), message: { role: "user", content: "Fix the login bug" } },
    { type: "message", id: "a2", parentId: "a1", timestamp: at(2), message: { role: "assistant", model: "sonnet", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }] } },
    { type: "message", id: "a3", parentId: "a2", timestamp: at(3), message: { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "TOOL_RESULT_TEXT" }] } },
    { type: "message", id: "a4", parentId: "a3", timestamp: at(4), message: { role: "assistant", model: "sonnet", content: [{ type: "text", text: "Fixed it." }] } },
    { type: "message", id: "b1", parentId: "a4", timestamp: at(5), message: { role: "user", content: [{ type: "text", text: "Abandoned branch" }] } },
    { type: "message", id: "a5", parentId: "a4", timestamp: at(6), message: { role: "user", content: [{ type: "text", text: "Now add a test" }] } },
    { type: "session_info", id: "a6", parentId: "a5", timestamp: at(7), name: "Login fix" },
  ].map((line) => JSON.stringify(line)).join("\n"));
  await writeFile(join(root, "claude", "projects", "-claude-project", "claude-1.jsonl"), [
    { type: "user", cwd: join(root, "claude-project"), timestamp: at(1), message: { role: "user", content: "Refactor the API" } },
    { type: "assistant", uuid: "5fc28689-010e-4773-8734-9bb4a8f65878", timestamp: at(2), message: { model: "claude-test", content: [{ type: "text", text: "Done refactoring." }] } },
    { type: "user", isCompactSummary: true, isVisibleInTranscriptOnly: true, timestamp: at(3), message: { role: "user", content: `This session is being continued from a previous conversation.${" Summary.".repeat(9_000)}` } },
    { type: "user", timestamp: at(4), message: { role: "user", content: "<command-name>/exit</command-name>" } },
    { type: "last-prompt", lastPrompt: "Refactor the API" },
  ].map((line) => JSON.stringify(line)).join("\n"));
  await utimes(join(root, "claude", "projects", "-claude-project", "claude-1.jsonl"), new Date("2026-10-09"), new Date("2026-10-09"));
  // "Yes, clear context" on a plan starts a new session whose first prompt is the approved plan (#2314).
  await writeFile(join(root, "claude", "projects", "-claude-project", "claude-plan.jsonl"), [
    { type: "user", origin: { kind: "auto-continuation" }, entrypoint: "claude-desktop", cwd: join(root, "claude-project"), timestamp: at(1), message: { role: "user", content: "Implement the following plan:\n\nShip it" } },
    { type: "assistant", timestamp: at(2), message: { model: "claude-test", content: [{ type: "text", text: "Shipped." }] } },
  ].map((line) => JSON.stringify(line)).join("\n"));
  // Another session started this Desktop chat; the user's words came in while Claude was busy, as a queued attachment (#2314).
  await writeFile(join(root, "claude", "projects", "-claude-project", "claude-queued.jsonl"), [
    { type: "user", origin: { kind: "peer", from: "lead" }, entrypoint: "claude-desktop", cwd: join(root, "claude-project"), timestamp: at(1), message: { role: "user", content: "Review the plan" } },
    { type: "attachment", attachment: { type: "queued_command", prompt: "Also check pricing", commandMode: "prompt", origin: { kind: "human" } }, timestamp: at(2) },
    { type: "assistant", timestamp: at(3), message: { model: "claude-test", content: [{ type: "text", text: "Pricing checked." }] } },
  ].map((line) => JSON.stringify(line)).join("\n"));
  await writeFile(join(piDir, "2026-09-01_pi-old.jsonl"), [
    { type: "session", id: "pi-old", timestamp: at(0), cwd: project },
    { type: "message", timestamp: at(1), message: { role: "user", content: "Old format question" } },
    { type: "message", timestamp: at(2), message: { role: "assistant", content: [{ type: "text", text: "Old format answer" }] } },
  ].map((line) => JSON.stringify(line)).join("\n"));
  await writeFile(join(piDir, "2026-09-02_bad.jsonl"), JSON.stringify({ type: "session", id: "../victim", cwd: project }) + "\n" + JSON.stringify({ type: "message", id: "x", parentId: null, message: { role: "user", content: "Escape" } }));
  await mkdir(join(piDir, "unreadable.jsonl"));
  const codexItem = (type: string, text: string) => ({ timestamp: "2026-09-02T10:00:00.000Z", type: "event_msg", payload: { type: "item_completed", item: { type, content: [{ text }] } } });
  const codexDir = join(root, "codex", "sessions", "2026", "09", "01");
  await mkdir(codexDir, { recursive: true });
  const codexResponse = (role: string, text: string) => ({ type: "response_item", payload: { type: "message", role, content: [{ type: "input_text", text }] } });
  const codexRollout = (id: string, question: string, items = true) => [
    { type: "session_meta", payload: { id, cwd: project, source: "cli", originator: "codex_cli_rs" } },
    codexResponse("user", "<environment_context>\n  <cwd>/project</cwd>\n</environment_context>"),
    codexResponse("user", question),
    codexResponse("assistant", "Compressed Codex answer"),
    codexItem("Plan", "1. Answer the question"),
    ...items ? [codexItem("UserMessage", question), codexItem("AgentMessage", "Compressed Codex answer")] : [],
    { timestamp: "2026-10-02T10:00:00.000Z", type: "event_msg", payload: { type: "thread_goal_updated" } },
  ].map((line) => JSON.stringify(line)).join("\n");
  const rollout = (id: string) => join(codexDir, `rollout-2026-09-01T10-00-00-${id}.jsonl`);
  await writeFile(`${rollout("0199a000-0000-7000-8000-00000000000c")}.zst`, zstdCompressSync(codexRollout("0199a000-0000-7000-8000-00000000000c", "Compressed Codex question")));
  await writeFile(`${rollout("0199a000-0000-7000-8000-00000000000d")}.zst`, zstdCompressSync(codexRollout("0199a000-0000-7000-8000-00000000000d", "Stale compressed copy")));
  await writeFile(rollout("0199a000-0000-7000-8000-00000000000d"), codexRollout("0199a000-0000-7000-8000-00000000000d", "Plain Codex question"));
  await utimes(rollout("0199a000-0000-7000-8000-00000000000d"), new Date("2026-09-01"), new Date("2026-09-01"));
  const resumed = [{ type: "event_msg", payload: { type: "task_started" } }, codexResponse("user", "Resumed question"), codexItem("UserMessage", "Resumed question"), codexItem("AgentMessage", "Resumed answer"),
    { type: "session_meta", payload: { id: "0199a000-0000-7000-8000-00000000000e", cwd: project, source: "cli" } }, codexResponse("user", "Resumed again"), codexResponse("assistant", "Again answer")];
  await writeFile(rollout("0199a000-0000-7000-8000-00000000000e"), [codexRollout("0199a000-0000-7000-8000-00000000000e", "Response-only Codex question", false), ...resumed.map((line) => JSON.stringify(line))].join("\n"));
  const db = new Database(join(root, "hermes", "state.db"));
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, model TEXT, started_at REAL NOT NULL, title TEXT, cwd TEXT, archived INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, timestamp REAL NOT NULL);`);
  const session = db.prepare("INSERT INTO sessions (id, source, model, started_at, title, cwd) VALUES (?, ?, 'hermes-4', 1, ?, ?)");
  const message = db.prepare("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)");
  session.run("h-cli", "cli", "Deploy plan", join(root, "hermes-project"));
  [["user", "Plan the deploy"], ["assistant", null], ["tool", "TOOL_RESULT_TEXT"], ["assistant", "Here is the plan."]].forEach(([role, content], index) => message.run("h-cli", role, content, 1_800_000_000 + index));
  session.run("h-telegram", "telegram", null, null);
  message.run("h-telegram", "user", JSON.stringify([{ type: "text", text: "Hi from Telegram" }]), 1_700_000_000);
  for (const source of ["cron", "acp"]) {
    session.run(`h-${source}`, source, null, project);
    message.run(`h-${source}`, "user", "Skip me", 1_700_000_000);
  }
  db.close();
  return { root, project };
}

async function t3Fixtures() {
  const root = await mkdtemp(join(tmpdir(), "import-t3-"));
  const project = join(root, "t3-project");
  const worktree = join(root, "t3-worktree");
  const gone = join(root, "deleted-worktree");
  const claudeDir = join(root, "claude", "projects", "-t3-worktree");
  const codexDir = join(root, "codex", "sessions", "2026", "10", "01");
  for (const dir of [project, worktree, claudeDir, codexDir, join(root, "t3", "userdata")]) await mkdir(dir, { recursive: true });
  for (const [name, value] of [["T3CODE_HOME", "t3"], ["CLAUDE_CONFIG_DIR", "claude"], ["CODEX_HOME", "codex"], ["PI_CODING_AGENT_DIR", "pi"], ["HERMES_HOME", "hermes"]]) {
    vi.stubEnv(name!, join(root, value!));
  }
  const ids = { codex: "0199a000-0000-7000-8000-000000000001", switched: "0199a000-0000-7000-8000-000000000002", gone: "0199a000-0000-7000-8000-000000000003", deleted: "0199a000-0000-7000-8000-000000000004", v1: "0199a000-0000-7000-8000-000000000005" };
  const lines = (items: object[]) => items.map((line) => JSON.stringify(line)).join("\n");
  const claude = (id: string, cwd: string) => writeFile(join(claudeDir, `${id}.jsonl`), lines([
    { type: "user", entrypoint: "sdk-ts", cwd, timestamp: "2026-10-01T10:00:01.000Z", message: { role: "user", content: "Native Claude text" } },
  ]));
  const codexItem = (type: string, text: string) => ({ type: "event_msg", payload: { type: "item_completed", item: { type, content: [{ text }] } } });
  const rollout = (id: string, cwd: string, body: object[]) => writeFile(join(codexDir, `rollout-2026-10-01T10-00-00-${id}.jsonl`), lines([
    { type: "session_meta", payload: { id, cwd, source: "vscode", originator: "T3 Code" } },
    ...body,
  ]));
  await claude("claude-t3", worktree);
  await claude("claude-v1", project);
  await rollout(ids.codex, project, [
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Speed up the build" }] } },
    { type: "event_msg", payload: { type: "agent_message", message: "Build is faster." } },
  ]);
  for (const [id, cwd] of [[ids.switched, worktree], [ids.gone, gone], [ids.deleted, project], [ids.v1, project]] as const) {
    await rollout(id, cwd, [codexItem("UserMessage", "Native Codex text"), codexItem("AgentMessage", "Native Codex reply")]);
  }
  const db = new Database(join(root, "t3", "userdata", "statev2.sqlite"));
  db.exec(`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, active_provider_thread_id TEXT, updated_at TEXT NOT NULL, deleted_at TEXT, payload_json TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, role TEXT NOT NULL, created_at TEXT NOT NULL, payload_json TEXT NOT NULL);
    CREATE TABLE projection_thread_messages (message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE provider_session_runtime (thread_id TEXT PRIMARY KEY, provider_name TEXT NOT NULL, resume_cursor_json TEXT);`);
  db.prepare("INSERT INTO projection_projects VALUES ('p1', ?, NULL)").run(project);
  const thread = db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, 'p1', ?, ?, '2026-10-01T10:00:00.000Z', ?, ?)");
  const provider = (id: string, driver: string, nativeId: string) => db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?)").run(id, JSON.stringify({ driver, nativeThreadRef: { driver, nativeId, strength: "strong" } }));
  const message = db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?)");
  const legacy = db.prepare("INSERT INTO projection_thread_messages VALUES (?, ?, ?, ?, ?)");
  const runtime = db.prepare("INSERT INTO provider_session_runtime VALUES (?, ?, ?)");
  const add = (id: string, title: string, active: [string, string] | null, payload: object, messages: [string, string][], deletedAt: string | null = null) => {
    thread.run(id, title, active && `pt-${id}`, deletedAt, JSON.stringify(payload));
    if (active) provider(`pt-${id}`, ...active);
    messages.forEach(([role, text], index) => message.run(`${id}-m${index}`, id, role, `2026-10-01T10:00:0${index}.000Z`, JSON.stringify({ text })));
  };
  add("t3-claude", "Dark mode", ["claudeAgent", "claude-t3"], { worktreePath: worktree }, [["user", "Add dark mode"], ["assistant", "Dark mode added."]]);
  provider("pt-t3-claude-before", "codex", ids.switched);
  add("t3-codex", "Faster build", ["codex", ids.codex], { worktreePath: null }, [["user", "Speed up the build"], ["assistant", "Build is faster."]]);
  add("t3-cursor", "Cursor chat", ["cursor", "cursor-1"], {}, [["user", "Rename the app"], ["system", "SYSTEM_TEXT"], ["assistant", "Renamed it."]]);
  add("t3-antigravity", "Antigravity chat", ["antigravity", "ag-1"], {}, [["user", "Write the docs"], ["assistant", "Docs written."]]);
  add("t3-gone", "", ["codex", ids.gone], { worktreePath: gone }, [["user", "Preview only"]]);
  [["user", "Old V1 question"], ["assistant", "Old V1 answer"]].forEach(([role, text], index) => legacy.run(`gone-${index}`, "t3-gone", role, text, `2026-09-01T10:00:0${index}.000Z`));
  add("t3-v1", "V1 Codex chat", null, { providerInstanceId: "codex", historyOrigin: "v1_import" }, [["user", "V1 Codex question"]]);
  runtime.run("t3-v1", "codex", JSON.stringify({ threadId: ids.v1 }));
  add("t3-v1-claude", "V1 Claude chat", null, { providerInstanceId: "claudeAgent", historyOrigin: "v1_import" }, [["user", "V1 Claude question"]]);
  runtime.run("t3-v1-claude", "claudeAgent", JSON.stringify({ threadId: "t3-v1-claude", resume: "claude-v1" }));
  add("t3-subagent", "Subagent", ["codex", "sub-1"], { lineage: { parentThreadId: "t3-codex", relationshipToParent: "subagent" } }, [["user", "Child task"]]);
  add("t3-deleted", "Deleted", ["codex", ids.deleted], {}, [["user", "Gone"]], "2026-10-02T00:00:00.000Z");
  add("t3-empty", "Empty", ["codex", "empty-1"], {}, []);
  db.close();
  return { project, worktree, ids };
}

async function conductorFixtures() {
  const root = await mkdtemp(join(tmpdir(), "import-conductor-"));
  const repo = join(root, "repo");
  const worktree = join(root, "conductor", "workspaces", "repo", "lima");
  const claudeDir = join(root, "claude", "projects", "-lima");
  const codexDir = join(root, "codex", "sessions", "2026", "10", "01");
  const exportDir = join(root, "export", "conductor-export-2026-11-05");
  for (const dir of [repo, worktree, claudeDir, codexDir, join(root, "app"), join(root, "clone"), join(root, "conductor", "workspaces", "gone", "davis"), join(root, "conductor", "workspaces", "gone", "lagos"), join(exportDir, "Cloud_ab12"), join(exportDir, "Elsewhere_cd34"), join(exportDir, "Clone_ef56")]) await mkdir(dir, { recursive: true });
  for (const [name, value] of [["CONDUCTOR_APP_DIR", "app"], ["CLAUDE_CONFIG_DIR", "claude"], ["CODEX_HOME", "codex"], ["T3CODE_HOME", "t3"], ["PI_CODING_AGENT_DIR", "pi"], ["HERMES_HOME", "hermes"]]) {
    vi.stubEnv(name!, join(root, value!));
  }
  const ids = { claude: "c0ffee00-0000-4000-8000-000000000001", cloud: "c0ffee00-0000-4000-8000-000000000002", codex: "0199a000-0000-7000-8000-0000000000c1" };
  const lines = (items: object[]) => items.map((line) => JSON.stringify(line)).join("\n");
  await writeFile(join(claudeDir, `${ids.claude}.jsonl`), lines([{ type: "user", entrypoint: "sdk-ts", cwd: worktree, timestamp: "2026-10-01T10:00:00.000Z", message: { role: "user", content: "The login page crashes" } }]));
  await writeFile(join(codexDir, `rollout-2026-10-01T10-00-00-${ids.codex}.jsonl`), lines([
    { type: "session_meta", payload: { id: ids.codex, cwd: worktree, source: "exec", originator: "codex_sdk_ts" } },
    { type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", content: [{ text: "Speed up the build" }] } } },
  ]));
  const db = new Database(join(root, "app", "conductor.db"));
  db.exec(`CREATE TABLE repos (id TEXT PRIMARY KEY, name TEXT, root_path TEXT, remote_url TEXT);
    CREATE TABLE workspaces (local_id TEXT PRIMARY KEY, id TEXT, repository_id TEXT, directory_name TEXT, workspace_path TEXT, state TEXT, hosting_server_url TEXT);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace_id TEXT, agent_type TEXT, claude_session_id TEXT, title TEXT DEFAULT 'Untitled', is_hidden INTEGER DEFAULT 0);
    CREATE TABLE session_messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, full_message TEXT, created_at TEXT, sent_at TEXT, cancelled_at TEXT);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  db.prepare("INSERT INTO settings VALUES ('conductor_root_path', ?)").run(join(root, "conductor"));
  db.prepare("INSERT INTO repos VALUES ('r1', 'repo', ?, 'git@github.com:acme/repo.git')").run(repo);
  db.prepare("INSERT INTO repos VALUES ('r2', 'clone', ?, 'https://github.com/acme/clone.git')").run(join(root, "clone"));
  db.prepare("INSERT INTO repos VALUES ('r3', 'gone', ?, NULL)").run(join(root, "gone"));
  db.prepare("INSERT INTO workspaces VALUES ('w5', 'w5', 'r3', 'davis', ?, 'ready', NULL)").run(join(root, "conductor", "workspaces", "gone", "davis"));
  db.prepare("INSERT INTO workspaces VALUES ('w6', 'w6', 'r3', 'lagos', ?, 'ready', NULL)").run(join(root, "conductor", "workspaces", "gone", "lagos"));
  const workspace = db.prepare("INSERT INTO workspaces VALUES (?, ?, 'r1', ?, ?, ?, ?)");
  workspace.run("w1", "w1", "lima", worktree, "ready", null);
  workspace.run("w2", "w2", "oslo", join(root, "conductor", "workspaces", "repo", "oslo"), "archived", "");
  workspace.run("w3", "w3", "lima", null, "ready", "/");
  workspace.run("w4", "w4", "cloud", "/home/vercel-sandbox/repo", "ready", "https://conductor.example");
  const session = db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)");
  const message = db.prepare("INSERT INTO session_messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const say = (sessionId: string, role: string, content: object | string | null, at: number, extra: { full?: object; sent?: string | null; cancelled?: string } = {}) => message.run(
    `${sessionId}-${at}`, sessionId, role, typeof content === "string" || content === null ? content : JSON.stringify(content), extra.full ? JSON.stringify(extra.full) : null,
    `2026-10-01T10:00:0${at}.000Z`, extra.sent === undefined ? `2026-10-01T10:00:0${at}.000Z` : extra.sent, extra.cancelled ?? null,
  );
  const reply = (text: string, model = "claude-opus-5-5") => ({ type: "assistant", parent_tool_use_id: null, message: { model, content: [{ type: "text", text }] } });
  session.run("s1", "w1", "claude", ids.claude, "Fix login", 0);
  say("s1", "user", "The login page crashes", 0);
  say("s1", "assistant", { type: "assistant", message: { content: [{ type: "thinking", thinking: "THINKING_TEXT" }] } }, 1);
  say("s1", "assistant", reply("Found the crash."), 2);
  say("s1", "assistant", { type: "user", message: { content: [{ type: "tool_result", content: "TOOL_RESULT_TEXT" }] } }, 3);
  say("s1", "assistant", { type: "result", result: "Found the crash." }, 4);
  say("s1", "user", "QUEUED_TEXT", 5, { sent: null });
  say("s1", "user", "CANCELLED_TEXT", 6, { cancelled: "2026-10-01T10:00:07.000Z" });
  session.run("s2", "w1", "claude", "c0ffee00-0000-4000-8000-00000000000b", "Untitled", 0);
  say("s2", "user", { type: "user", message: { role: "user", content: [{ type: "text", text: "Add a regression test" }] } }, 0);
  say("s2", "assistant", null, 1, { full: reply("Test added.") });
  session.run("s3", "w1", "claude", null, "Closed tab", 1);
  say("s3", "user", "Old closed chat", 0);
  session.run("s4", "w2", "claude", null, "Archived work", 0);
  say("s4", "user", "Archived question", 0);
  say("s4", "assistant", reply("Archived answer."), 1);
  session.run("s5", "w3", "codex", ids.codex, "Faster build", 0);
  say("s5", "user", "Speed up the build", 0);
  say("s5", "assistant", { event: { type: "item.completed", item: { id: "i1", type: "agentMessage", text: "Build is faster.", phase: "final_answer" } }, thread_id: ids.codex }, 1);
  session.run("s11", "w5", "claude", null, "Repo folder gone", 0);
  say("s11", "user", "Fix the footer", 0);
  say("s11", "assistant", reply("Fixed it."), 1);
  session.run("s12", "w6", "claude", null, "Second worktree", 0);
  say("s12", "user", "Fix the header", 0);
  say("s12", "assistant", reply("Fixed that too."), 1);
  session.run("s13", "w3", "gemini", null, "Unknown agent", 0);
  say("s13", "user", "Tidy the docs", 0);
  say("s13", "assistant", reply("Tidied them."), 1);
  session.run("s10", "w3", "cursor", null, "Cursor chat", 0);
  say("s10", "user", "Rename the app", 0);
  say("s10", "assistant", reply("Renamed it."), 1);
  session.run("s9", "w1", "claude", "c0ffee00-0000-4000-8000-00000000000c", "Compacted chat", 0);
  say("s9", "user", "A very long chat", 0);
  say("s9", "assistant", { type: "system", subtype: "compact_boundary", compact_metadata: { pre_tokens: 1_000_000 } }, 1);
  say("s9", "assistant", reply("Still going."), 2);
  session.run("s8", "w3", "codex", "0199a000-0000-7000-8000-0000000000c2", "No Codex here", 0);
  say("s8", "user", "Tidy the imports", 0);
  say("s8", "assistant", { type: "item.completed", item: { id: "i1", type: "agent_message", text: "Imports are tidy." } }, 1);
  session.run("s6", "w4", "claude", null, "Cloud chat", 0);
  say("s6", "user", "Cloud only", 0);
  session.run("s7", "w1", "claude", null, "Untitled", 0);
  db.close();

  const chat = (title: string | null, messages: unknown[]) => JSON.stringify({ title, created_at: "2026-10-04T03:00:00.000Z", archived_at: null, agent: "claude", model: "opus-5-5-1m", workspace: "Cloud", messages });
  const agent = (at: number, content: object) => ({ role: "agent", sender: null, created_at: `2026-10-04T03:00:0${at}.000Z`, content });
  const user = (at: number, sender: string, text: string, attachments: string[] = []) => ({ role: "user", sender, created_at: `2026-10-04T03:00:0${at}.000Z`, content: { text, attachments } });
  await writeFile(join(exportDir, "user.json"), JSON.stringify({ name: "Maty", email: "maty@example.com" }));
  await writeFile(join(exportDir, "Cloud_ab12", "workspace.json"), JSON.stringify({ name: "Cloud", repo_url: "https://github.com/acme/repo", organization: "Acme" }));
  await writeFile(join(exportDir, "Cloud_ab12", `2026-10-04_Check_the_sandbox_${ids.cloud}.json`), chat("Check the sandbox", [
    null,
    user(0, "Maty", "@⟦shot (1).png⟧(.context%2Fattachments%2Fassets%2Fa1%2Fshot%20(1).png) Check the sandbox", ["Cloud_ab12/attachments/chat/18fc3eb2_shot (1).png", "Cloud_ab12/attachments/chat/c8e843cd_logs.txt"]),
    agent(1, { type: "system", subtype: "init", cwd: "/home/vercel-sandbox/repo", session_id: ids.cloud }),
    agent(2, { type: "assistant", message: { model: "claude-opus-5-5", content: [{ type: "thinking", thinking: "THINKING_TEXT", signature: "sig" }, { type: "tool_use", id: "toolu_done", name: "Bash", input: { command: "uname -a" } }] } }),
    agent(3, { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_done", content: "TOOL_RESULT_TEXT" }] } }),
    agent(4, reply("Sandbox is fine.")),
    agent(5, { type: "result", subtype: "success", result: "Sandbox is fine." }),
    user(6, "Teammate", "Also check the logs"),
    agent(7, reply("Logs are clean.")),
    agent(8, { type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_cut_off", name: "Bash", input: {} }] } }),
  ]));
  await writeFile(join(exportDir, "Cloud_ab12", `2026-10-04_Fix_login_${ids.claude}.json`), chat("Fix login", [user(0, "Maty", "The login page crashes")]));
  await writeFile(join(exportDir, "Cloud_ab12", "2026-10-04_Untitled_c0ffee00-0000-4000-8000-00000000000e.json"), chat(null, []));
  await writeFile(join(root, "outside.json"), chat("Outside", [user(0, "Maty", "OUTSIDE_TEXT")]));
  await symlink(join(root, "outside.json"), join(exportDir, "Cloud_ab12", "2026-10-04_Link_c0ffee00-0000-4000-8000-00000000000f.json"));
  await writeFile(join(exportDir, "Elsewhere_cd34", "workspace.json"), JSON.stringify({ name: "Elsewhere", repo_url: "https://github.com/acme/elsewhere" }));
  await writeFile(join(exportDir, "Elsewhere_cd34", "2026-10-05_Untitled_c0ffee00-0000-4000-8000-000000000010.json"), chat(null, [user(0, "Maty", "Plan the launch")]));
  await writeFile(join(exportDir, "Clone_ef56", "workspace.json"), JSON.stringify({ name: "Clone", repo_url: "https://github.com/acme/clone" }));
  await writeFile(join(exportDir, "Clone_ef56", "2026-10-06_Use_my_clone_c0ffee00-0000-4000-8000-000000000011.json"), chat("Use my clone", [user(0, "Maty", "Use my clone")]));
  return { root, repo, worktree, ids, exportDir: dirname(exportDir) };
}

async function importAll(harness: TestAppHarness, hostId: string, wanted: Parameters<typeof importNativeSessions>[2] | (() => ReturnType<typeof importNativeSessions>), installed: (agent: string) => boolean = () => true) {
  let importing = true;
  const attaching = (async () => {
    while (importing) {
      const queued = await waitForQueuedCommand(harness, ({ command }) => command.type === "environment.attach" || command.type === "project.inspect" || command.type === "provider.installation.status" || command.type === "provider.health", 100).catch(() => null);
      if (queued?.command.type === "provider.health") await reportQueuedCommandSuccess(harness, queued, { supported: true, health: { status: "ready", statusMessage: null, accountEmail: null, planLabel: null, installedVersion: null, minimumSupportedVersion: null, canInstall: false, canUpdate: false, loginCommand: null } });
      if (queued?.command.type === "project.inspect") await reportQueuedCommandSuccess(harness, queued, { path: queued.command.path, gitRemoteUrl: null });
      if (queued?.command.type === "provider.installation.status") await reportQueuedCommandSuccess(harness, queued, { executableName: queued.command.providerId, executablePath: null, installed: installed(queued.command.providerId), installSource: installed(queued.command.providerId) ? "external" : "notInstalled", currentVersion: null, latestVersion: null, minimumSupportedVersion: null, npmPackageName: null, npmGlobalPackageVersion: null, installAction: null, needsUpdate: false, versionUnsupported: false });
      if (queued?.command.type === "environment.attach") {
        await reportQueuedCommandSuccess(harness, queued, { path: queued.command.path, isGitRepo: true, isWorktree: false, branchName: "main", defaultBranch: "main", transcript: [] });
      }
    }
  })();
  const result = await (typeof wanted === "function" ? wanted() : importNativeSessions(harness.deps, hostId, wanted));
  importing = false;
  await attaching;
  return result;
}

async function sendFirstMessage(harness: TestAppHarness, threadId: string) {
  const thread = getThread(harness.deps.db, threadId)!;
  const deferred = resolveDeferredFirstTurnContext(harness.deps.db, thread);
  const fork = pendingImportFork(harness.deps.db, threadId);
  await sendThreadMessage(harness.deps, {
    environment: getEnvironment(harness.deps.db, thread.environmentId!)!,
    payload: { input: textInput("What's next?"), mode: "start", model: "default", permissionMode: "full", reasoningLevel: "medium", serviceTier: "default" },
    thread,
    trigger: "user",
  });
  const start = await waitForQueuedCommand(harness, ({ command }) => command.type === "thread.start" && command.threadId === threadId);
  if (start.command.type !== "thread.start") throw new Error("Expected thread.start");
  const sent = start.command.input.map((part) => (part.type === "text" ? part.text : part.type)).join("\n");
  return { deferred, fork, startFork: start.command.fork, sent };
}

describe("Pi, Hermes, and T3 Code chat import", () => {
  it("rewinds an imported Claude edit to the previous reply and refuses a missing checkpoint", async () => {
    const { root, project } = await fixtures();
    const uuid = "e72bad25-b06e-4d94-8c11-80ae1d0c328f";
    const reply = { type: "assistant", message: { model: "claude-test", content: [{ type: "text", text: "Done" }] } };
    await writeFile(join(root, "claude", "projects", "-claude-project", "edit.jsonl"), [
      { type: "user", cwd: project, message: { content: "First" } },
      { ...reply, uuid: "8a63e2f5-ceaf-4bfc-aa54-dda82496863f" },
      { ...reply, uuid },
      { ...reply, isSidechain: true, uuid: "b2b73521-2032-447b-a067-6c47b3fb2461" },
      { type: "user", message: { content: "Second" } },
      reply,
      { type: "user", message: { content: "Third" } },
    ].map((line) => JSON.stringify(line)).join("\n"));
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, { id: "host-import-edit" });
      const { imported } = await importAll(harness, host.id, [{ harness: "claude-code", id: "edit" }]);
      const { threadId } = imported[0]!;
      const thread = getThread(harness.db, threadId)!;
      const requests = listEvents(harness.db, { threadId }).filter((row) => row.type === "client/turn/requested");
      const edit = (index: number) => editThreadMessage(harness.deps, {
        thread, environment: getEnvironment(harness.db, thread.environmentId!)!,
        payload: { operationId: `edit-${index}`, expectedRequestSequence: requests[index]!.sequence, input: textInput("Replacement") },
      });
      await expect(edit(2)).rejects.toThrow("no editable history checkpoint");
      await Promise.all([
        expect(edit(1)).resolves.toMatchObject({ ok: true }),
        waitForQueuedCommand(harness, ({ command }) => command.type === "thread.rewind.prepare").then(async (rewind) => {
          expect(rewind.command).toMatchObject({ sourceProviderThreadId: "edit", retainThroughProviderCheckpoint: uuid });
          await reportQueuedCommandSuccess(harness, rewind, { providerThreadId: "staged" });
        }),
      ]);
    });
  });

  it("imports Hermes profile and root chats while skipping hidden, broken and locked profiles", async () => {
    const { root } = await fixtures();
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const profiles = join(root, "hermes", "profiles");
    await mkdir(join(profiles, "broken"), { recursive: true });
    await writeFile(join(profiles, "broken", "state.db"), "unreadable");
    for (const name of ["work", ".deleted"]) {
      const dir = join(profiles, name);
      await mkdir(dir, { recursive: true });
      const db = new Database(join(dir, "state.db"));
      db.exec(`CREATE TABLE sessions (id TEXT, source TEXT, model TEXT);
        CREATE TABLE messages (id INTEGER, session_id TEXT, role TEXT, content TEXT, timestamp REAL);
        INSERT INTO sessions VALUES ('${name}', 'cli', 'hermes-4');
        INSERT INTO messages VALUES (1, '${name}', 'user', 'Profile question', 1800000005);`);
      db.close();
    }
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, { id: "host-hermes-profile" });
      await mkdir(join(profiles, "busy"));
      const busy = new Database(join(profiles, "busy", "state.db"));
      busy.exec("BEGIN EXCLUSIVE");
      const chats = await listNativeSessions(harness.deps).finally(() => busy.close());
      const sessions = chats.filter(chat => chat.harness === "acp-hermes-agent");
      expect(sessions.map(chat => chat.id)).toEqual(["work", "h-cli", "h-telegram"]);
      const { imported } = await importAll(harness, host.id, [{ harness: "acp-hermes-agent", id: "work" }]);
      expect(threadMessages(harness.db, imported[0]!.threadId)).toEqual([{ role: "user", text: "Profile question" }]);

      await writeFile(join(root, "hermes", "state.db"), "unreadable");
      const scan = await harness.app.request("/api/v1/cloudroom/import/sessions", { headers: { Accept: "application/x-ndjson" } });
      expect((await scan.text()).trim().split("\n").map(line => JSON.parse(line))).toContainEqual({
        harness: "acp-hermes-agent", sessions: [], error: "Couldn’t read these chats.",
      });
    });
  });

  it("lists every app, forks Claude Code and Pi on the first message, and hands Hermes the text", async () => {
    const { root, project } = await fixtures();
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, { id: "host-import-more" });
      const sessions = await listNativeSessions(harness.deps);
      expect(sessions.map(({ harness: app, id, title, cwd }) => [app, id, title, cwd]).sort((a, b) => a[1]!.localeCompare(b[1]!))).toEqual([
        ["codex", "0199a000-0000-7000-8000-00000000000c", "Compressed Codex question", project],
        ["codex", "0199a000-0000-7000-8000-00000000000d", "Plain Codex question", project],
        ["codex", "0199a000-0000-7000-8000-00000000000e", "Response-only Codex question", project],
        ["claude-code", "claude-1", "Refactor the API", join(root, "claude-project")],
        ["claude-code", "claude-plan", "Implement the following plan:", join(root, "claude-project")],
        ["claude-code", "claude-queued", "Also check pricing", join(root, "claude-project")],
        ["acp-hermes-agent", "h-cli", "Deploy plan", join(root, "hermes-project")],
        ["acp-hermes-agent", "h-telegram", "Hi from Telegram", homedir()],
        ["pi", "pi-1", "Login fix", project],
        ["pi", "pi-old", "Old format question", project],
      ]);

      const result = await importAll(harness, host.id, [
        { harness: "claude-code", id: "claude-1" },
        { harness: "claude-code", id: "claude-plan" },
        { harness: "claude-code", id: "claude-queued" },
        { harness: "codex", id: "0199a000-0000-7000-8000-00000000000c" },
        { harness: "codex", id: "0199a000-0000-7000-8000-00000000000d" },
        { harness: "codex", id: "0199a000-0000-7000-8000-00000000000e" },
        { harness: "pi", id: "pi-1" },
        { harness: "pi", id: "pi-old" },
        { harness: "acp-hermes-agent", id: "h-cli" },
      ]);
      expect(result.skipped).toEqual([]);
      const threadId = (id: string) => result.imported.find((entry) => entry.id === id)!.threadId;

      const claude = await sendFirstMessage(harness, threadId("claude-1"));
      expect(claude.fork).toEqual({ sourceProviderThreadId: "claude-1" });
      expect(claude.deferred).toBeNull();
      expect(claude.startFork).toEqual({ sourceProviderThreadId: "claude-1" });
      expect(claude.sent).toBe("What's next?");
      expect(threadMessages(harness.deps.db, threadId("claude-plan"))).toEqual([{ role: "user", text: "Implement the following plan:\n\nShip it" }, { role: "agent", text: "Shipped." }]);
      expect(threadMessages(harness.deps.db, threadId("claude-queued"))).toEqual([{ role: "user", text: "Also check pricing" }, { role: "agent", text: "Pricing checked." }]);

      expect(threadMessages(harness.deps.db, threadId("0199a000-0000-7000-8000-00000000000c"))).toEqual([
        { role: "user", text: "Compressed Codex question" },
        { role: "agent", text: "Compressed Codex answer" },
      ]);
      expect(threadMessages(harness.deps.db, threadId("0199a000-0000-7000-8000-00000000000d"))).toEqual([
        { role: "user", text: "Plain Codex question" },
        { role: "agent", text: "Compressed Codex answer" },
      ]);
      expect(threadMessages(harness.deps.db, threadId("0199a000-0000-7000-8000-00000000000e"))).toEqual([
        { role: "user", text: "Response-only Codex question" },
        { role: "agent", text: "Compressed Codex answer" },
        { role: "user", text: "Resumed question" },
        { role: "agent", text: "Resumed answer" },
        { role: "user", text: "Resumed again" },
        { role: "agent", text: "Again answer" },
      ]);
      expect(threadMessages(harness.deps.db, threadId("pi-1"))).toEqual([
        { role: "user", text: "Fix the login bug" },
        { role: "agent", text: "Fixed it." },
        { role: "user", text: "Now add a test" },
      ]);
      expect(threadMessages(harness.deps.db, threadId("pi-old"))).toEqual([
        { role: "user", text: "Old format question" },
        { role: "agent", text: "Old format answer" },
      ]);
      expect(existsSync(join(root, "pi-bridge", "import-pi-1.jsonl"))).toBe(true);
      const pi = await sendFirstMessage(harness, threadId("pi-1"));
      expect(pi.fork).toEqual({ sourceProviderThreadId: "import-pi-1" });
      expect(pi.deferred).toBeNull();
      expect(pi.startFork).toEqual({ sourceProviderThreadId: "import-pi-1" });
      expect(pi.sent).toBe("What's next?");

      const hermes = await sendFirstMessage(harness, threadId("h-cli"));
      expect(hermes.fork).toBeNull();
      expect(hermes.startFork).toBeUndefined();
      expect(hermes.sent).toContain("imported from Hermes Agent as text only");
      expect(hermes.sent).toContain("Plan the deploy");
      expect(hermes.sent).toContain("Here is the plan.");
      expect(hermes.sent).toContain("What's next?");
      expect(hermes.sent).not.toContain("TOOL_RESULT_TEXT");

      const updatedAt = Object.fromEntries(sessions.map(({ id, updatedAt }) => [id, updatedAt]));
      expect([updatedAt["claude-1"], updatedAt["0199a000-0000-7000-8000-00000000000d"]]).toEqual([Date.parse("2026-10-01T10:00:02.000Z"), Date.parse("2026-09-02T10:00:00.000Z")]);
      expect(threadMessages(harness.deps.db, threadId("claude-1"))).toEqual([{ role: "user", text: "Refactor the API" }, { role: "agent", text: "Done refactoring." }, { role: "user", text: "What's next?" }]);
    });
  }, 60_000);

  it("ignores null Codex message content parts", async () => {
    const root = await mkdtemp(join(tmpdir(), "import-codex-null-"));
    const codexDir = join(root, "codex", "sessions");
    await mkdir(codexDir, { recursive: true });
    for (const [name, value] of [["PI_CODING_AGENT_DIR", "pi"], ["HERMES_HOME", "hermes"], ["CLAUDE_CONFIG_DIR", "claude"], ["CODEX_HOME", "codex"], ["T3CODE_HOME", "t3"]]) {
      vi.stubEnv(name!, join(root, value!));
    }
    const id = "0199a000-0000-7000-8000-00000000000e";
    await writeFile(join(codexDir, `rollout-2026-10-01T10-00-00-${id}.jsonl`), [
      { type: "session_meta", payload: { id, cwd: root, source: "cli", originator: "codex_cli_rs" } },
      { type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", content: [null, { text: "Keep this message" }] } } },
    ].map((line) => JSON.stringify(line)).join("\n"));
    await withTestHarness(async (harness) => {
      expect(await listNativeSessions(harness.deps)).toEqual([{ harness: "codex", id, title: "Keep this message", cwd: root, updatedAt: expect.any(Number) }]);
    });
  });

  it("imports a Codex chat whose only user lines are setup context, keeping its replies (#3345)", async () => {
    const root = await mkdtemp(join(tmpdir(), "import-codex-replies-"));
    const codexDir = join(root, "codex", "sessions");
    await mkdir(codexDir, { recursive: true });
    for (const [name, value] of [["PI_CODING_AGENT_DIR", "pi"], ["HERMES_HOME", "hermes"], ["CLAUDE_CONFIG_DIR", "claude"], ["CODEX_HOME", "codex"], ["T3CODE_HOME", "t3"]]) {
      vi.stubEnv(name!, join(root, value!));
    }
    const id = "0199a000-0000-7000-8000-00000000000f";
    const message = (role: string, text: string) => ({ type: "response_item", payload: { type: "message", role, content: [{ type: "input_text", text }] } });
    await writeFile(join(codexDir, `rollout-2026-10-01T10-00-00-${id}.jsonl`), [
      { type: "session_meta", payload: { id, cwd: root, source: "vscode", originator: "Codex Desktop" } },
      { type: "event_msg", payload: { type: "task_started" } },
      { type: "turn_context", payload: { model: "gpt-test" } },
      message("user", "<user_instructions>\nSetup\n</user_instructions>"),
      message("user", "<environment_context>\n  <cwd>/project</cwd>\n</environment_context>"),
      ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => message("assistant", `Reply ${n}`)),
    ].map((line) => JSON.stringify(line)).join("\n"));
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, { id: "host-import-replies" });
      expect((await listNativeSessions(harness.deps)).map((session) => session.id)).toEqual([id]);
      const result = await importAll(harness, host.id, [{ harness: "codex", id }]);
      expect(result.skipped).toEqual([]);
      expect(threadMessages(harness.deps.db, result.imported[0]!.threadId)).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ role: "agent", text: `Reply ${n}` })));
    });
  }, 60_000);

  it("uses the triggering Claude project mention only as a fallback title (#5858)", async () => {
    const { root, project } = await fixtures();
    const dir = join(root, "claude", "projects", "-claude-project");
    const content = `<wake reason="mention" current-time="2026-10-01T10:00:00Z">
<project>Website</project>
<message>Earlier context</message>
<message trigger="true">Fix the header</message>
</wake>`;
    const user = JSON.stringify({ type: "user", cwd: project, message: { content } });
    await writeFile(join(dir, "mention.jsonl"), user);
    await writeFile(join(dir, "named.jsonl"), user + "\n" + JSON.stringify({ type: "custom-title", customTitle: "Layout" }));
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, { id: "host-import-mention" });
      const { imported } = await importAll(harness, host.id, [{ harness: "claude-code", id: "mention" }, { harness: "claude-code", id: "named" }]);
      expect(imported.map(({ threadId }) => getThread(harness.deps.db, threadId)?.title)).toEqual(["Fix the header", "Layout"]);
      expect(threadMessages(harness.deps.db, imported[0]!.threadId)).toEqual([{ role: "user", text: content }]);
    });
  });

  it("ignores null Claude message content parts", async () => {
    const root = await mkdtemp(join(tmpdir(), "import-claude-null-"));
    const project = join(root, "project");
    const claudeDir = join(root, "claude", "projects", "project");
    await mkdir(project, { recursive: true });
    await mkdir(claudeDir, { recursive: true });
    for (const [name, value] of [["PI_CODING_AGENT_DIR", "pi"], ["HERMES_HOME", "hermes"], ["CLAUDE_CONFIG_DIR", "claude"], ["CODEX_HOME", "codex"], ["T3CODE_HOME", "t3"]]) {
      vi.stubEnv(name!, join(root, value!));
    }
    await writeFile(join(claudeDir, "claude-null.jsonl"), [
      { type: "user", cwd: project, timestamp: "2026-10-01T10:00:00.000Z", message: { role: "user", content: [null, { type: "text", text: "Keep this message" }] } },
      { type: "assistant", timestamp: "2026-10-01T10:00:01.000Z", message: { content: [null, { type: "text", text: "Keep this reply" }] } },
    ].map((line) => JSON.stringify(line)).join("\n"));
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, { id: "host-import-claude-null" });
      expect((await listNativeSessions(harness.deps)).map(({ id, title }) => [id, title])).toEqual([["claude-null", "Keep this message"]]);
      const result = await importAll(harness, host.id, [{ harness: "claude-code", id: "claude-null" }]);
      expect(result.skipped).toEqual([]);
      expect(threadMessages(harness.deps.db, result.imported[0]!.threadId)).toEqual([{ role: "user", text: "Keep this message" }, { role: "agent", text: "Keep this reply" }]);
    });
  });

  it("lists a Claude Desktop chat whose first message is over 4 MB, such as a pasted image (#2314)", async () => {
    const root = await mkdtemp(join(tmpdir(), "import-claude-big-"));
    const claudeDir = join(root, "claude", "projects", "C--Users-me-proj");
    await mkdir(claudeDir, { recursive: true });
    for (const name of ["PI_CODING_AGENT_DIR", "HERMES_HOME", "CODEX_HOME", "T3CODE_HOME"]) vi.stubEnv(name, join(root, name));
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(root, "claude"));
    const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "A".repeat(5 * 1024 * 1024) } };
    await writeFile(join(claudeDir, "claude-big.jsonl"), [
      { type: "queue-operation", operation: "enqueue", timestamp: "2026-12-01T10:00:00.000Z" },
      { type: "user", origin: { kind: "human" }, entrypoint: "claude-desktop", cwd: "C:\\Users\\me\\proj", timestamp: "2026-12-01T10:00:00.000Z", message: { role: "user", content: [image, { type: "text", text: "Fix this header" }] } },
    ].map((line) => JSON.stringify(line)).join("\r\n"));
    await withTestHarness(async (harness) => {
      expect((await listNativeSessions(harness.deps)).map(({ id, title, cwd }) => [id, title, cwd])).toEqual([["claude-big", "Fix this header", "C:\\Users\\me\\proj"]]);
    });
  });

  it("lists a Claude Desktop chat moved to another folder under the folder it now lives in (#4690)", async () => {
    const root = await mkdtemp(join(tmpdir(), "import-claude-moved-"));
    const scratch = join(root, "scratch"), real = join(root, "real"), claudeDir = join(root, "claude", "projects", real.replace(/[^a-zA-Z0-9]/g, "-"));
    for (const dir of [scratch, real, claudeDir]) await mkdir(dir, { recursive: true });
    for (const name of ["PI_CODING_AGENT_DIR", "HERMES_HOME", "CODEX_HOME", "T3CODE_HOME"]) vi.stubEnv(name, join(root, name));
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(root, "claude"));
    const reply = { type: "assistant", message: { model: "claude-test", content: [{ type: "text", text: "Done." }] } };
    await writeFile(join(claudeDir, "claude-moved.jsonl"), [
      { type: "user", cwd: scratch, message: { role: "user", content: "Start here" } }, { ...reply, cwd: scratch },
      { type: "user", cwd: real, message: { role: "user", content: "Now in the real project" } }, { ...reply, cwd: real },
    ].map((line) => JSON.stringify(line)).join("\n"));
    await withTestHarness(async (harness) => {
      expect((await listNativeSessions(harness.deps)).map(({ id, cwd }) => [id, cwd])).toEqual([["claude-moved", real]]);
      // A folder Claude can't enter (root and Windows ignore mode 000): keep the first cwd, as before.
      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        await chmod(real, 0o000);
        expect((await listNativeSessions(harness.deps)).map(({ id, cwd }) => [id, cwd])).toEqual([["claude-moved", scratch]]);
        await chmod(real, 0o755);
      }
      // A file where the new folder was: keep the first cwd, as before.
      await rm(real, { recursive: true });
      await writeFile(real, "");
      expect((await listNativeSessions(harness.deps)).map(({ id, cwd }) => [id, cwd])).toEqual([["claude-moved", scratch]]);
    });
  });

  it("finds a Claude Desktop chat's folder where Windows Claude Desktop moved it, only when exactly one matches (#2314)", () => {
    const env = { APPDATA: "C:\\Users\\me\\AppData\\Roaming", LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" }, base = "C:\\Users\\me\\AppData\\Local\\Claude-Data";
    const fs = (pkgs: string[], dirs: string[], files: string[] = []) => ({
      stat: (path: string) => {
        if (dirs.includes(path)) return statSync(import.meta.dirname);
        if (files.includes(path)) return statSync(import.meta.filename);
        return undefined;
      },
      list: (dir: string) => (dir === base ? pkgs : []),
    });
    const old = "c:/users/me/appdata/roaming/claude/scratch/abc", moved = (pkg: string) => `${base}\\${pkg}\\scratch\\abc`;
    expect(movedClaudeFolder(old, "win32", env, fs(["pkg", "other"], [moved("pkg")]))).toBe(moved("pkg"));
    const collision = fs(
      ["pkg", "other"],
      [moved("pkg")],
      [old, moved("other")],
    );
    expect(movedClaudeFolder(old, "win32", env, collision)).toBe(moved("pkg"));
    const fileOnly = fs(["pkg"], [], [moved("pkg")]);
    expect(movedClaudeFolder(old, "win32", env, fileOnly)).toBe(old);
    const unreadable = {
      ...fileOnly,
      stat: () => {
        throw new Error("EACCES");
      },
    };
    expect(movedClaudeFolder(old, "win32", env, unreadable)).toBe(old);
    for (const [cwd, packages, existing, platform] of [
      [old, ["pkg", "other"], [moved("pkg"), moved("other")], "win32"],
      [old, ["pkg"], [], "win32"],
      [old, ["pkg"], [old, moved("pkg")], "win32"],
      ["C:\\Users\\me\\AppData\\Roaming\\Claude\\..\\Code\\abc", ["pkg"], [`${base}\\Code\\abc`], "win32"],
      ["C:\\Users\\me\\AppData\\Roaming\\Claude-Old\\scratch\\abc", ["pkg"], [moved("pkg")], "win32"],
      [old, ["pkg"], [moved("pkg")], "darwin"],
    ] as [string, string[], string[], NodeJS.Platform][]) expect(movedClaudeFolder(cwd, platform, env, fs(packages, existing))).toBe(cwd);
  });

  it("names the chats it leaves out: one by one when a person may expect them, else a count per reason (#2314)", async () => {
    const root = await mkdtemp(join(tmpdir(), "import-left-out-"));
    const claudeDir = join(root, "claude", "projects", "p"), codexDir = join(root, "codex", "sessions");
    for (const dir of [claudeDir, codexDir]) await mkdir(dir, { recursive: true });
    for (const name of ["PI_CODING_AGENT_DIR", "HERMES_HOME", "T3CODE_HOME"]) vi.stubEnv(name, join(root, name));
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(root, "claude"));
    vi.stubEnv("CODEX_HOME", join(root, "codex"));
    const reply = { type: "assistant", timestamp: "2026-12-01T10:00:01.000Z", message: { model: "claude-test", content: [{ type: "text", text: "Done." }] } };
    const chats: Record<string, object[]> = {
      "slash-only": [{ type: "user", cwd: root, message: { content: "<command-name>/review</command-name>" } }, reply, { type: "custom-title", customTitle: "2. COO" }],
      "model-only": [{ type: "user", cwd: root, message: { content: "<command-name>/model</command-name>" } }],
      "sdk": [{ type: "user", entrypoint: "sdk-ts", cwd: root, message: { content: "From a script" } }, reply],
      "side": [{ type: "user", isSidechain: true, cwd: root, message: { content: "Subtask" } }, reply],
      "agent-old": [{ type: "user", cwd: root, message: { content: "Old subagent" } }, reply],
      // Claude's own session-list summary run, with no metadata to tell it apart (#3844).
      "summary": [{ type: "user", entrypoint: "claude-desktop", cwd: root, message: { content: "Context: This summary will be shown in a list to help users and Claude choose which chat to open.\n\nSummarize the chat." } }, reply],
      // A Cloudroom thread that only ran /review is already in Cloudroom, not skipped, even kept under two folders.
      "own-review": [{ type: "user", cwd: root, message: { content: "<command-name>/review</command-name>" } }, reply],
      "alias": [{ type: "user", cwd: root, message: { content: "Typed once" } }, reply],
    };
    for (const [id, lines] of Object.entries(chats)) await writeFile(join(claudeDir, `${id}.jsonl`), lines.map((line) => JSON.stringify(line)).join("\n"));
    // Claude's alias copies: a newer one without the typed message still lists the chat once, never also as skipped.
    await mkdir(join(root, "claude", "projects", "p-alias"));
    await writeFile(join(root, "claude", "projects", "p-alias", "own-review.jsonl"), await readFile(join(claudeDir, "own-review.jsonl")));
    await writeFile(join(root, "claude", "projects", "p-alias", "alias.jsonl"), [{ type: "user", cwd: root, message: { content: "<command-name>/compact</command-name>" } }, { ...reply, timestamp: "2026-12-02T10:00:00.000Z" }].map((line) => JSON.stringify(line)).join("\n"));
    await writeFile(join(codexDir, "rollout-2026-12-01T10-00-00-0199a000-0000-7000-8000-0000000000aa.jsonl"), JSON.stringify({ type: "session_meta", payload: { id: "0199a000-0000-7000-8000-0000000000aa", cwd: root, source: "exec" } }));
    await writeFile(join(codexDir, "rollout-2026-12-01T10-00-00-0199a000-0000-7000-8000-0000000000bb.jsonl"), JSON.stringify({ type: "session_meta", payload: { id: "0199a000-0000-7000-8000-0000000000bb", cwd: root, source: "cli" } }));
    await withTestHarness(async (harness) => {
      seedTurnStarted(harness.deps, { threadId: seedThreadFixture(harness).thread.id, turnId: "t1", providerThreadId: "own-review" });
      const left: LeftOut = { skipped: [], leftOut: [] };
      expect((await listNativeSessions(harness.deps, undefined, left)).map(({ id, title }) => [id, title])).toEqual([["alias", "Typed once"]]);
      expect(left.skipped).toEqual([{ harness: "claude-code", id: "slash-only", title: "2. COO", reason: "No message typed by a person, only slash commands, images, or messages from other agents or apps.", updatedAt: Date.parse(reply.timestamp) }]);
      expect(left.leftOut.map(({ harness: app, reason, count }) => [app, reason, count]).sort()).toEqual([
        ["claude-code", "already in Cloudroom", 1], ["claude-code", "from subagents", 2], ["claude-code", "run by a script or another app, Cloudroom included", 1], ["claude-code", "that summarize other chats", 1],
        ["claude-code", "with no messages", 1], ["codex", "run by a script or another app, Cloudroom included", 1], ["codex", "with no messages", 1],
      ]);
    });
  });

  it("handles unmatched Claude system reminders in linear time", async () => {
    const root = await mkdtemp(join(tmpdir(), "import-claude-reminders-"));
    const claudeDir = join(root, "claude", "projects", "project");
    await mkdir(claudeDir, { recursive: true });
    for (const name of ["PI_CODING_AGENT_DIR", "HERMES_HOME", "CODEX_HOME", "T3CODE_HOME"]) vi.stubEnv(name, join(root, name));
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(root, "claude"));
    const text = "<system-reminder>".repeat(20_000);
    await writeFile(join(claudeDir, "claude-reminders.jsonl"), JSON.stringify({ type: "user", cwd: root, message: { content: text } }));
    await withTestHarness(async (harness) => {
      const started = performance.now();
      const sessions = await listNativeSessions(harness.deps);
      expect(sessions.map((session) => session.title)).toEqual([`${text.slice(0, 77)}…`]);
      expect(performance.now() - started).toBeLessThan(2_000);
    });
  });

  it("imports T3 Code chats: forks Claude Code and Codex, hands other agents the text, and hides duplicates", async () => {
    const { project, worktree, ids } = await t3Fixtures();
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, { id: "host-import-t3" });
      const sessions = await listNativeSessions(harness.deps);
      expect(sessions.map(({ harness: app, id, title, cwd }) => [app, id, title, cwd]).sort((a, b) => a[1]!.localeCompare(b[1]!))).toEqual([
        ["t3code", "t3-antigravity", "Antigravity chat", project],
        ["t3code", "t3-claude", "Dark mode", worktree],
        ["t3code", "t3-codex", "Faster build", project],
        ["t3code", "t3-cursor", "Cursor chat", project],
        ["t3code", "t3-gone", "Preview only", project],
        ["t3code", "t3-v1", "V1 Codex chat", project],
        ["t3code", "t3-v1-claude", "V1 Claude chat", project],
      ]);
      expect(Object.keys(sessions[0]!)).not.toContain("native");

      const result = await importAll(harness, host.id, sessions.map(({ harness: app, id }) => ({ harness: app, id })));
      expect(result.skipped).toEqual([]);
      const threadId = (id: string) => result.imported.find((entry) => entry.id === id)!.threadId;
      const imported = (id: string) => ({ provider: getThread(harness.deps.db, threadId(id))!.providerId, fork: pendingImportFork(harness.deps.db, threadId(id)) });

      expect(imported("t3-claude")).toEqual({ provider: "claude-code", fork: { sourceProviderThreadId: "claude-t3" } });
      expect(threadMessages(harness.deps.db, threadId("t3-claude"))).toEqual([{ role: "user", text: "Add dark mode" }, { role: "agent", text: "Dark mode added." }]);
      expect(imported("t3-codex")).toEqual({ provider: "codex", fork: { sourceProviderThreadId: ids.codex } });
      expect(threadMessages(harness.deps.db, threadId("t3-codex"))).toEqual([{ role: "user", text: "Speed up the build" }, { role: "agent", text: "Build is faster." }]);
      expect(imported("t3-v1")).toEqual({ provider: "codex", fork: { sourceProviderThreadId: ids.v1 } });
      expect(imported("t3-v1-claude")).toEqual({ provider: "claude-code", fork: { sourceProviderThreadId: "claude-v1" } });
      expect(imported("t3-cursor")).toEqual({ provider: "acp-cursor", fork: null });
      expect(imported("t3-antigravity")).toEqual({ provider: "claude-code", fork: null });
      expect(imported("t3-gone")).toEqual({ provider: "codex", fork: null });
      expect(threadMessages(harness.deps.db, threadId("t3-gone"))).toEqual([{ role: "user", text: "Old V1 question" }, { role: "agent", text: "Old V1 answer" }]);

      expect((await sendFirstMessage(harness, threadId("t3-codex"))).startFork).toEqual({ sourceProviderThreadId: ids.codex });
      const cursor = await sendFirstMessage(harness, threadId("t3-cursor"));
      expect(cursor.startFork).toBeUndefined();
      expect(cursor.sent).toContain("imported from T3 Code as text only");
      expect(cursor.sent).toContain("Renamed it.");
      expect(cursor.sent).not.toContain("SYSTEM_TEXT");

      const left: LeftOut = { skipped: [], leftOut: [] };
      expect(await listNativeSessions(harness.deps, undefined, left)).toEqual([]);
      expect(left.leftOut.map(({ harness: app, reason, count }) => [app, reason, count]).sort()).toEqual([
        // Codex chats the T3 import brought over count as already in Cloudroom, not as T3 Code's.
        ["claude-code", "run by a script or another app, Cloudroom included", 2], ["codex", "already in Cloudroom", 3], ["codex", "listed under T3 Code or Conductor", 2], ["t3code", "already in Cloudroom", 7],
      ]);
    });
  }, 60_000);

  it("reads T3 Code's older state.sqlite, and reports an unreadable database instead of an empty list", async () => {
    const root = await mkdtemp(join(tmpdir(), "import-t3-legacy-"));
    const project = join(root, "project");
    const codexDir = join(root, "codex", "sessions", "2026", "10", "01");
    for (const dir of [project, codexDir, join(root, "t3", "userdata")]) await mkdir(dir, { recursive: true });
    for (const name of ["CLAUDE_CONFIG_DIR", "PI_CODING_AGENT_DIR", "HERMES_HOME"]) vi.stubEnv(name, join(root, name));
    vi.stubEnv("CODEX_HOME", join(root, "codex"));
    vi.stubEnv("T3CODE_HOME", join(root, "t3"));
    const codexId = "0199a000-0000-7000-8000-0000000000a1";
    await writeFile(join(codexDir, `rollout-2026-10-01T10-00-00-${codexId}.jsonl`), [
      { type: "session_meta", payload: { id: codexId, cwd: project, source: "vscode", originator: "T3 Code" } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Native Codex text" }] } },
    ].map((line) => JSON.stringify(line)).join("\n"));
    const db = new Database(join(root, "t3", "userdata", "state.sqlite"));
    db.exec(`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, deleted_at TEXT);
      CREATE TABLE projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, worktree_path TEXT, updated_at TEXT NOT NULL, deleted_at TEXT);
      CREATE TABLE projection_thread_messages (message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE provider_session_runtime (thread_id TEXT PRIMARY KEY, provider_name TEXT NOT NULL, resume_cursor_json TEXT);`);
    db.prepare("INSERT INTO projection_projects VALUES ('p1', ?, NULL)").run(project);
    const thread = db.prepare("INSERT INTO projection_threads VALUES (?, 'p1', ?, NULL, '2026-10-01T10:00:00.000Z', ?)");
    const message = db.prepare("INSERT INTO projection_thread_messages VALUES (?, ?, ?, ?, ?)");
    thread.run("old-codex", "Old chat", null);
    message.run("m0", "old-codex", "user", "Old question", "2026-10-01T10:00:00.000Z");
    message.run("m1", "old-codex", "assistant", "Old answer", "2026-10-01T10:00:01.000Z");
    db.prepare("INSERT INTO provider_session_runtime VALUES ('old-codex', 'codex', ?)").run(JSON.stringify({ threadId: codexId }));
    thread.run("old-deleted", "Deleted", "2026-10-02T00:00:00.000Z");
    message.run("m2", "old-deleted", "user", "Gone", "2026-10-01T10:00:00.000Z");
    db.close();
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, { id: "host-import-t3-legacy" });
      const left: LeftOut = { skipped: [], leftOut: [] };
      expect((await listNativeSessions(harness.deps, undefined, left)).map(({ harness: app, id, title, cwd }) => [app, id, title, cwd])).toEqual([["t3code", "old-codex", "Old chat", project]]);
      expect(left.t3Error).toBeUndefined();
      expect(left.leftOut).toContainEqual({ harness: "codex", reason: "listed under T3 Code or Conductor", count: 1 });

      // A damaged newer database wins over the old copy, and its failure shows instead of an empty T3 list.
      await writeFile(join(root, "t3", "userdata", "statev2.sqlite"), "not a database");
      const broken: LeftOut = { skipped: [], leftOut: [] };
      expect(await listNativeSessions(harness.deps, undefined, broken)).toEqual([]);
      expect(broken.t3Error).toBe("Cloudroom couldn’t read your T3 Code chats. Check that T3 Code can open them.");
      expect(broken.leftOut).toContainEqual({ harness: "codex", reason: "from T3 Code while its database is unreadable", count: 1 });
      const result = await importAll(harness, host.id, [{ harness: "t3code", id: "old-codex" }]);
      expect(result.skipped.map(({ reason }) => reason)).toEqual([broken.t3Error]);

      await rm(join(root, "t3", "userdata", "statev2.sqlite"));
      const legacy = await importAll(harness, host.id, [{ harness: "t3code", id: "old-codex" }]);
      expect(legacy.skipped).toEqual([]);
      const threadId = legacy.imported[0]!.threadId;
      expect(getThread(harness.deps.db, threadId)!.providerId).toBe("codex");
      expect(pendingImportFork(harness.deps.db, threadId)).toEqual({ sourceProviderThreadId: codexId });
      expect(threadMessages(harness.deps.db, threadId)).toEqual([{ role: "user", text: "Old question" }, { role: "agent", text: "Old answer" }]);
    });
  }, 60_000);

  it("imports Conductor chats from its database and its Cloud export, each chat once", async () => {
    const { root, repo, worktree, ids, exportDir } = await conductorFixtures();
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, { id: "host-import-conductor" });
      expect((await listNativeSessions(harness.deps)).map(({ harness: app, id, title, cwd }) => [app, id, title, cwd]).sort((a, b) => a[1]!.localeCompare(b[1]!))).toEqual([
        ["conductor", "s1", "Fix login", worktree],
        ["conductor", "s10", "Cursor chat", worktree],
        ["conductor", "s11", "Repo folder gone", join(root, "conductor", "workspaces", "gone", "davis")],
        ["conductor", "s12", "Second worktree", join(root, "conductor", "workspaces", "gone", "lagos")],
        ["conductor", "s13", "Unknown agent", worktree],
        ["conductor", "s2", "Add a regression test", worktree],
        ["conductor", "s3", "Closed tab", worktree],
        ["conductor", "s4", "Archived work", repo],
        ["conductor", "s5", "Faster build", worktree],
        ["conductor", "s8", "No Codex here", worktree],
        ["conductor", "s9", "Compacted chat", worktree],
      ]);

      const result = await importAll(harness, host.id, ["s1", "s2", "s3", "s4", "s5"].map((id) => ({ harness: "conductor" as const, id })));
      expect(result.skipped).toEqual([]);
      const threadId = (id: string, from = result) => from.imported.find((entry) => entry.id === id)!.threadId;
      const imported = (id: string, from = result) => {
        const thread = getThread(harness.deps.db, threadId(id, from))!;
        return { provider: thread.providerId, fork: pendingImportFork(harness.deps.db, thread.id), path: getEnvironment(harness.deps.db, thread.environmentId!)!.path, project: listProjectSourcesByProjectIds(harness.deps.db, [thread.projectId])[0]!.path };
      };
      expect(imported("s1")).toEqual({ provider: "claude-code", fork: { sourceProviderThreadId: ids.claude }, path: worktree, project: repo });
      expect(threadMessages(harness.deps.db, threadId("s1"))).toEqual([{ role: "user", text: "The login page crashes" }, { role: "agent", text: "Found the crash." }]);
      const rebuilt = { sourceProviderThreadId: expect.stringMatching(/^[0-9a-f-]{36}$/) };
      expect(imported("s2")).toEqual({ provider: "claude-code", fork: rebuilt, path: worktree, project: repo });
      expect(threadMessages(harness.deps.db, threadId("s2"))).toEqual([{ role: "user", text: "Add a regression test" }, { role: "agent", text: "Test added." }]);
      expect(imported("s3")).toEqual({ provider: "claude-code", fork: null, path: worktree, project: repo });
      const textOnly = await sendFirstMessage(harness, threadId("s3"));
      expect(textOnly.sent).toContain("imported from Conductor as text only");
      expect(textOnly.sent).toContain("Old closed chat");
      expect(imported("s4")).toEqual({ provider: "claude-code", fork: rebuilt, path: repo, project: repo });
      expect(imported("s5")).toEqual({ provider: "codex", fork: { sourceProviderThreadId: ids.codex }, path: worktree, project: repo });
      expect(threadMessages(harness.deps.db, threadId("s5"))).toEqual([{ role: "user", text: "Speed up the build" }, { role: "agent", text: "Build is faster." }]);
      expect((await listConductorExport(harness.deps, exportDir)).map(({ id, title, cwd }) => [id, title, cwd]).sort()).toEqual([
        [ids.cloud, "Check the sandbox", repo],
        ["c0ffee00-0000-4000-8000-000000000010", "Plan the launch", homedir()],
        ["c0ffee00-0000-4000-8000-000000000011", "Use my clone", join(root, "clone")],
      ]);
      const goneRepo = await importAll(harness, host.id, ["s11", "s12"].map((id) => ({ harness: "conductor" as const, id })));
      const [davis, lagos] = ["s11", "s12"].map((id) => getThread(harness.deps.db, threadId(id, goneRepo))!);
      expect(getProject(harness.deps.db, davis!.projectId)?.name).toBe("gone");
      expect(lagos!.projectId).toBe(davis!.projectId);
      expect(getEnvironment(harness.deps.db, lagos!.environmentId!)?.path).toBe(join(root, "conductor", "workspaces", "gone", "lagos"));
      const githubOnly = createRemoteProject(harness.deps.db, harness.deps.hub, { name: "Acme clone", gitRemoteUrl: "https://github.com/acme/clone.git" });
      const cloud = await importAll(harness, host.id, () => importConductorExport(harness.deps, host.id, exportDir));
      expect(cloud.skipped).toEqual([]);
      expect(imported(ids.cloud, cloud)).toEqual({ provider: "claude-code", fork: rebuilt, path: repo, project: repo });
      expect(threadMessages(harness.deps.db, threadId(ids.cloud, cloud))).toEqual([
        { role: "user", text: "@shot (1).png Check the sandbox\n\n[Attached: logs.txt]" },
        { role: "agent", text: "Sandbox is fine." },
        { role: "user", text: "Teammate: Also check the logs" },
        { role: "agent", text: "Logs are clean." },
      ]);
      const first = await sendFirstMessage(harness, threadId(ids.cloud, cloud));
      expect(first.sent).toBe("What's next?");
      const sessionId = first.startFork!.sourceProviderThreadId;
      const folder = (await realpath(repo)).replace(/[^a-zA-Z0-9]/g, "-");
      const session = (await readFile(join(root, "claude", "projects", folder, `${sessionId}.jsonl`), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
      expect(session.map(({ type, message }) => [type, typeof message.content === "string" ? message.content : message.content.map((block: { type: string }) => block.type)])).toEqual([
        ["user", "@shot (1).png Check the sandbox\n\n[Attached: logs.txt]"],
        ["assistant", ["thinking", "tool_use"]],
        ["user", ["tool_result"]],
        ["assistant", ["text"]],
        ["user", "Teammate: Also check the logs"],
        ["assistant", ["text"]],
      ]);
      expect(session.every((line, index) => line.parentUuid === (session[index - 1]?.uuid ?? null) && line.sessionId === sessionId && line.entrypoint === "sdk-ts")).toBe(true);
      expect((await importConductorExport(harness.deps, host.id, exportDir)).imported).toEqual([]);
      const cloneThread = getThread(harness.deps.db, threadId("c0ffee00-0000-4000-8000-000000000011", cloud))!;
      expect([cloneThread.projectId, getEnvironment(harness.deps.db, cloneThread.environmentId!)!.path]).toEqual([githubOnly.id, join(root, "clone")]);
    });
  }, 60_000);

  it.each([
    ["Codex is missing: a Codex chat moves to Claude Code", "s8", ["codex"], "claude-code", null, "test-provider-default"],
    ["the agent is unknown: the chat lands on Claude Code with its default model", "s13", [], "claude-code", null, "test-provider-default"],
    ["a Claude chat was compacted: it comes over as text", "s9", [], "claude-code", null, "claude-opus-5-5"],
    ["Claude Code is missing: a Claude chat moves to Codex", "s2", ["claude-code"], "codex", null, "test-provider-default"],
    ["no agent is installed: a Cursor chat stays readable on Claude Code", "s10", ["acp-cursor", "claude-code", "codex"], "claude-code", null, "test-provider-default"],
    ["no agent is installed: a Claude chat keeps its memory for later", "s2", ["claude-code", "codex"], "claude-code", { sourceProviderThreadId: expect.any(String) }, "claude-opus-5-5"],
  ])("imports a Conductor chat when %s", async (_name, id, missing, provider, fork, model) => {
    await conductorFixtures();
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, { id: `host-import-${id}-${missing.length}-${provider}` });
      const { imported, skipped } = await importAll(harness, host.id, [{ harness: "conductor", id }], (agent) => !missing.includes(agent));
      expect(skipped).toEqual([]);
      const threadId = imported[0]!.threadId;
      expect([getThread(harness.deps.db, threadId)!.providerId, pendingImportFork(harness.deps.db, threadId)]).toEqual([provider, fork]);
      expect(threadMessages(harness.deps.db, threadId).length).toBe(2);
      expect(getLastExecutionOptions(harness.deps, threadId)?.model).toBe(model);
    });
  }, 60_000);

  it("skips null Conductor messages and handles unmatched mentions in linear time", async () => {
    const root = await mkdtemp(join(tmpdir(), "import-conductor-malformed-"));
    const workspace = join(root, "Workspace_ab12");
    await mkdir(workspace, { recursive: true });
    await writeFile(join(root, "user.json"), "{}");
    await writeFile(join(workspace, "workspace.json"), "{}");
    const id = "c0ffee00-0000-4000-8000-000000000012";
    const text = "@⟦".repeat(100_000);
    await writeFile(join(workspace, `chat_${id}.json`), JSON.stringify({ messages: [null, { role: "user", created_at: "2026-10-04T03:00:00.000Z", content: { text } }] }));
    await withTestHarness(async (harness) => {
      const started = performance.now();
      const sessions = await listConductorExport(harness.deps, root);
      expect(sessions.map((session) => [session.id, session.title])).toEqual([[id, `${text.slice(0, 77)}…`]]);
      expect(performance.now() - started).toBeLessThan(2_000);
    });
  }, 60_000);

  it("dates imported chats by the original chat, and a later turn still moves one to the top", async () => {
    const root = await mkdtemp(join(tmpdir(), "import-dates-"));
    await mkdir(join(root, "claude", "projects", "p"), { recursive: true });
    await mkdir(join(root, "claude", "projects", "p-alias"), { recursive: true });
    for (const name of ["PI_CODING_AGENT_DIR", "ROOM_PI_BRIDGE_SESSION_DIR", "HERMES_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "T3CODE_HOME"]) vi.stubEnv(name, join(root, name === "CLAUDE_CONFIG_DIR" ? "claude" : name));
    const at = (month: number, minute: number) => `2026-0${month}-01T10:0${minute}:00.000Z`;
    for (const month of [1, 2, 3]) {
      await writeFile(join(root, "claude", "projects", "p", `chat-${month}.jsonl`), [{ type: "user", cwd: root, timestamp: at(month, 0), message: { role: "user", content: `Chat ${month}` } },
        { type: "assistant", timestamp: at(month, 5), message: { content: [{ type: "text", text: "Done." }] } }].map((line) => JSON.stringify(line)).join("\n"));
    }
    // Claude keeps one session under a folder alias and its real path: it imports once, even when asked for twice.
    await writeFile(join(root, "claude", "projects", "p-alias", "chat-1.jsonl"), await readFile(join(root, "claude", "projects", "p", "chat-1.jsonl")));
    await withTestHarness(async (harness) => {
      const hostId = seedHostSession(harness.deps, { id: "host-import-dates" }).host.id;
      expect((await listNativeSessions(harness.deps)).map(({ id }) => id)).toEqual(["chat-3", "chat-2", "chat-1"]);
      // `room-cli import --id` (#1071): an unknown ID or a chat it would skip imports nothing, so chat-3 still imports below.
      await writeFile(join(root, "claude", "projects", "p", "chat-gone.jsonl"), JSON.stringify({ type: "user", cwd: join(root, "gone"), timestamp: at(1, 0), message: { role: "user", content: "Gone" } }));
      await expect(importNativeSessions(harness.deps, hostId, ["chat-3", "nope", "chat-gone"].map((id) => ({ harness: "claude-code" as const, id })), undefined, true)).rejects.toThrow(/nope: Not found.*chat-gone: Its folder no longer exists/);
      const result = await importAll(harness, hostId, [3, 2, 1, 1].map((month) => ({ harness: "claude-code", id: `chat-${month}` })));
      const threads = () => result.imported.map(({ threadId }) => getThread(harness.deps.db, threadId)!);
      expect(threads().map((thread) => [thread.title, thread.createdAt, thread.latestAttentionAt])).toEqual([3, 2, 1].map((month) => [`Chat ${month}`, Date.parse(at(month, 0)), Date.parse(at(month, 5))]));
      for (const type of ["run.preparing", "run.started", "run.succeeded"] as const) applyThreadLifecycleEvent(harness.deps.db, { threadId: result.imported[2]!.threadId, event: { type } });
      expect(threads()[2]!.latestAttentionAt).toBeGreaterThan(Date.now() - 60_000);
      // `--config-dir` (#1928): a chat in another config folder lists and imports from there, and is copied into the default one so Claude can fork it.
      const other = join(root, "claude-work"), chat = join(other, "projects", "w", "chat-w.jsonl");
      await mkdir(dirname(chat), { recursive: true });
      await writeFile(chat, await readFile(join(root, "claude", "projects", "p", "chat-1.jsonl")));
      expect((await listNativeSessions(harness.deps, other)).map(({ id }) => id)).toEqual(["chat-w"]);
      expect((await importAll(harness, hostId, () => importNativeSessions(harness.deps, hostId, [{ harness: "claude-code", id: "chat-w" }], other))).imported).toHaveLength(1);
      expect(await readFile(join(root, "claude", "projects", "w", "chat-w.jsonl"), "utf8")).toBe(await readFile(chat, "utf8"));
      // An older, different copy of the same chat in the default folder would be forked instead: skip it, change neither file.
      const newer = join(other, "projects", "c", "chat-c.jsonl"), older = join(root, "claude", "projects", "c", "chat-c.jsonl");
      await mkdir(dirname(newer), { recursive: true });
      await mkdir(dirname(older), { recursive: true });
      await writeFile(newer, await readFile(join(root, "claude", "projects", "p", "chat-3.jsonl")));
      await writeFile(older, await readFile(join(root, "claude", "projects", "p", "chat-2.jsonl")));
      const conflict = await importAll(harness, hostId, () => importNativeSessions(harness.deps, hostId, [{ harness: "claude-code", id: "chat-c" }], other));
      expect([conflict.imported, conflict.skipped.map(({ reason }) => reason)]).toEqual([[], [`A different copy of this chat is already in ${older}. Remove or update that copy, then import again.`]]);
      expect([await readFile(newer, "utf8"), await readFile(older, "utf8")]).toEqual(await Promise.all([3, 2].map((month) => readFile(join(root, "claude", "projects", "p", `chat-${month}.jsonl`), "utf8"))));
      // Claude forks the session from any project folder, so a different copy under another folder alias blocks it too.
      const aliased = join(other, "projects", "d", "chat-d.jsonl"), alias = join(root, "claude", "projects", "e", "chat-d.jsonl");
      await mkdir(dirname(aliased), { recursive: true });
      await mkdir(dirname(alias), { recursive: true });
      await writeFile(aliased, await readFile(join(root, "claude", "projects", "p", "chat-3.jsonl")));
      await writeFile(alias, await readFile(join(root, "claude", "projects", "p", "chat-2.jsonl")));
      const aliasConflict = await importAll(harness, hostId, () => importNativeSessions(harness.deps, hostId, [{ harness: "claude-code", id: "chat-d" }], other));
      expect([aliasConflict.imported, aliasConflict.skipped.map(({ reason }) => reason), existsSync(join(root, "claude", "projects", "d", "chat-d.jsonl"))]).toEqual([[], [`A different copy of this chat is already in ${alias}. Remove or update that copy, then import again.`], false]);
      await expect(listNativeSessions(harness.deps, join(root, "nope"))).rejects.toThrow("No Claude Code chats");
    });
  }, 60_000);
});

describe("Claude Code and Codex chat import", () => {
  it("puts chats from a repo, its subfolder, and its worktrees in one project", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "import-group-")));
    const repo = join(root, "app"), sub = join(repo, "web"), worktree = join(root, "codex-worktrees", "a1", "app"), claudeTree = join(repo, ".claude", "worktrees", "fix");
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
    await mkdir(sub, { recursive: true });
    await writeFile(join(sub, "a.txt"), "a");
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("commit", "-qm", "init");
    git("worktree", "add", "-q", worktree);
    git("worktree", "add", "-q", claudeTree);
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(root, "claude"));
    vi.stubEnv("CODEX_HOME", join(root, "codex"));
    const claude = async (id: string, cwd: string) => {
      const dir = join(root, "claude", "projects", id);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `${id}.jsonl`), [
        { type: "user", cwd, timestamp: "2026-10-01T10:00:00.000Z", message: { role: "user", content: `Question ${id}` } },
        { type: "assistant", timestamp: "2026-10-01T10:00:01.000Z", message: { model: "claude-x", content: [{ type: "text", text: "Answer" }] } },
      ].map((line) => JSON.stringify(line)).join("\n"));
    };
    const codex = async (id: string, cwd: string) => {
      const dir = join(root, "codex", "sessions", "2026", "10", "01");
      await mkdir(dir, { recursive: true });
      const item = (type: string, text: string) => ({ timestamp: "2026-10-01T10:00:00.000Z", type: "event_msg", payload: { type: "item_completed", item: { type, content: [{ text }] } } });
      await writeFile(join(dir, `rollout-2026-10-01T10-00-00-${id}.jsonl`), [
        { type: "session_meta", payload: { id, cwd, source: "vscode", originator: "codex_desktop" } }, item("UserMessage", `Question ${id}`), item("AgentMessage", "Answer"),
      ].map((line) => JSON.stringify(line)).join("\n"));
    };
    const ids = { root: "0199b000-0000-7000-8000-000000000001", tree: "0199b000-0000-7000-8000-000000000002" };
    await claude("claude-sub", sub);
    await claude("claude-tree", claudeTree);
    await codex(ids.root, repo);
    await codex(ids.tree, worktree);
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, { id: "host-import-group" });
      const result = await importAll(harness, host.id, [
        { harness: "claude-code", id: "claude-sub" }, { harness: "claude-code", id: "claude-tree" }, { harness: "codex", id: ids.root }, { harness: "codex", id: ids.tree },
      ]);
      expect(result.skipped).toEqual([]);
      const threads = result.imported.map(({ threadId }) => getThread(harness.deps.db, threadId)!);
      expect(new Set(threads.map((thread) => thread.projectId)).size).toBe(1);
      expect(listProjectSourcesByProjectIds(harness.deps.db, [threads[0]!.projectId]).map((source) => source.path)).toEqual([repo]);
      expect(threads.map((thread) => getEnvironment(harness.deps.db, thread.environmentId!)!.path)).toEqual([sub, claudeTree, repo, worktree]);
    });
  }, 60_000);

  it("imports Codex chats without a live codex CLI, accepts appServer sessions, and strips Windows verbatim paths", async () => {
    expect(stripWindowsVerbatimPrefix("\\\\?\\C:\\Users\\me\\repo")).toBe("C:\\Users\\me\\repo");
    expect(stripWindowsVerbatimPrefix("\\\\?\\c:\\")).toBe("c:\\");
    expect(stripWindowsVerbatimPrefix("\\\\?\\UNC\\server\\share\\repo")).toBe("\\\\?\\UNC\\server\\share\\repo");
    expect(stripWindowsVerbatimPrefix("/Users/me/repo")).toBe("/Users/me/repo");

    const root = await mkdtemp(join(tmpdir(), "import-codex-nocli-"));
    const codexDir = join(root, "codex", "sessions", "2026", "11", "28");
    await mkdir(codexDir, { recursive: true });
    for (const name of ["PI_CODING_AGENT_DIR", "HERMES_HOME", "CLAUDE_CONFIG_DIR", "T3CODE_HOME"]) vi.stubEnv(name, join(root, name));
    vi.stubEnv("CODEX_HOME", join(root, "codex"));
    const id = "0199c000-0000-7000-8000-000000000001";
    const ownId = "0199c000-0000-7000-8000-000000000002";
    const writeRollout = (sid: string, originator: string, text: string) => writeFile(join(codexDir, `rollout-2026-11-28T09-00-00-${sid}.jsonl`), [
      { type: "session_meta", payload: { id: sid, cwd: root, source: "appServer", originator } },
      { type: "turn_context", payload: { model: "gpt-5.4" } },
      { type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", content: [{ text }] } } },
      { type: "event_msg", payload: { type: "item_completed", item: { type: "AgentMessage", content: [{ text: "Fixed." }] } } },
    ].map((line) => JSON.stringify(line)).join("\n"));
    await writeRollout(id, "codex_desktop", "Import without CLI");
    await writeRollout(ownId, "bb", "Cloudroom own thread");

    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, { id: "host-import-codex-nocli" });
      const rpc = registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: (request) => {
          if (request.command.type === "provider.list_models") {
            return { ok: false, errorCode: "provider_cli_missing", errorMessage: "codex not found" };
          }
          if (request.command.type === "project.inspect") {
            return { ok: true, result: { path: request.command.path, gitRemoteUrl: null } };
          }
          if (request.command.type === "environment.attach") {
            return { ok: true, result: { path: request.command.path, isGitRepo: true, isWorktree: false, branchName: "main", defaultBranch: "main", transcript: [] } };
          }
          throw new Error(`Unexpected RPC command ${request.command.type}`);
        },
      });
      try {
        expect((await listNativeSessions(harness.deps)).map(({ id: sid }) => sid)).toEqual([id]);
        const result = await importNativeSessions(harness.deps, host.id, [{ harness: "codex", id }]);
        expect(result.skipped).toEqual([]);
        expect(result.imported).toHaveLength(1);
        expect(rpc.requests.filter((req) => req.command.type === "provider.list_models")).toEqual([]);
        expect(threadMessages(harness.deps.db, result.imported[0]!.threadId)).toEqual([
          { role: "user", text: "Import without CLI" },
          { role: "agent", text: "Fixed." },
        ]);
        expect(getLastExecutionOptions(harness.deps, result.imported[0]!.threadId)?.model).toBe("gpt-5.4");
      } finally {
        rpc.unregister();
      }
    });
  }, 60_000);
});

describe("Antigravity, OpenCode, and Cursor chat import", () => {
  const varint = (value: number) => {
    const out: number[] = [];
    let n = BigInt(value);
    do {
      let byte = Number(n & 127n);
      n >>= 7n;
      if (n > 0n) byte |= 128;
      out.push(byte);
    } while (n > 0n);
    return Buffer.from(out);
  };
  const protoField = (num: number, val: Buffer | number) => Buffer.isBuffer(val)
    ? Buffer.concat([varint((num << 3) | 2), varint(val.length), val])
    : Buffer.concat([varint(num << 3), varint(val)]);

  async function agentFixtures() {
    const root = await realpath(await mkdtemp(join(tmpdir(), "import-agents-")));
    const project = join(root, "proj");
    const agyDir = join(root, "agy");
    const ocDir = join(root, "opencode");
    const curUser = join(root, "cursor-user");
    const curCfg = join(root, "cursor-cfg");
    for (const dir of [
      project,
      join(agyDir, "brain", "agy-1", ".system_generated", "logs"),
      join(agyDir, "brain", "agy-own", ".system_generated", "logs"),
      join(agyDir, "brain", "agy-sub", ".system_generated", "logs"),
      join(ocDir, "storage", "session", "global"),
      join(ocDir, "storage", "message", "oc-legacy"),
      join(ocDir, "storage", "part", "m1"),
      join(curUser, "globalStorage"),
      join(curUser, "workspaceStorage", "ws1"),
      join(curCfg, "projects", "proj", "agent-transcripts", "cur-jsonl"),
      join(curCfg, "chats", "hash1", "cur-cli"),
      join(curCfg, "acp-sessions", "cur-acp"),
    ]) await mkdir(dir, { recursive: true });
    for (const [name, value] of [
      ["CLAUDE_CONFIG_DIR", join(root, "claude")],
      ["CODEX_HOME", join(root, "codex")],
      ["PI_CODING_AGENT_DIR", join(root, "pi")],
      ["HERMES_HOME", join(root, "hermes")],
      ["T3CODE_HOME", join(root, "t3")],
      ["CONDUCTOR_APP_DIR", join(root, "conductor")],
      ["ANTIGRAVITY_CLI_DIR", agyDir],
      ["OPENCODE_DATA_DIR", ocDir],
      ["OPENCODE_DB", join(ocDir, "opencode.db")],
      ["CURSOR_USER_DIR", curUser],
      ["CURSOR_CONFIG_DIR", curCfg],
    ]) vi.stubEnv(name!, value!);

    // 1. Antigravity CLI fixtures (prefers transcript_full.jsonl, skips subagents and Cloudroom prompts)
    const agyDb = new Database(join(agyDir, "conversation_summaries.db"));
    agyDb.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, preview TEXT, step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT, parent_conversation_id TEXT, nesting_depth INTEGER);");
    const agyInsert = agyDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    agyInsert.run("agy-1", "Antigravity task", "", 4, "2026-12-15 10:00:00+00:00", JSON.stringify([`file://${project}`]), "", 0);
    agyInsert.run("agy-own", "Own thread", "", 2, "2026-12-15 10:01:00+00:00", JSON.stringify([`file://${project}`]), "", 0);
    agyInsert.run("agy-sub", "Subagent", "", 2, "2026-12-15 10:02:00+00:00", JSON.stringify([`file://${project}`]), "agy-1", 1);
    agyDb.close();
    await writeFile(join(agyDir, "brain", "agy-1", ".system_generated", "logs", "transcript.jsonl"), JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>\nTruncated\n</USER_REQUEST>" }));
    await writeFile(join(agyDir, "brain", "agy-1", ".system_generated", "logs", "transcript_full.jsonl"), [
      { type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-12-15T09:59:00Z", content: "<USER_REQUEST>\nShip Antigravity import\n</USER_REQUEST>" },
      { type: "PLANNER_RESPONSE", source: "MODEL", created_at: "2026-12-15T10:00:00Z", model: "gemini-4-neon", thinking: "THINKING_HIDDEN", content: "Full Antigravity answer." },
    ].map((line) => JSON.stringify(line)).join("\n"));
    await writeFile(join(agyDir, "brain", "agy-own", ".system_generated", "logs", "transcript.jsonl"), JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>\n<system_instructions>\nYou are working inside Cloudroom, an IDE" }));

    // 2. OpenCode fixtures (v2 session_v2 + session_message, v1 session + message + part, legacy JSON, subagent + probe skipped)
    const ocDb = new Database(join(ocDir, "opencode.db"));
    ocDb.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);
      CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);`);
    ocDb.prepare("INSERT INTO session_v2 VALUES ('oc-v2', NULL, ?, 'New session - 2026-12-15', 1765792000000, 1765792100000)").run(project);
    ocDb.prepare("INSERT INTO session_v2 VALUES ('oc-sub', 'oc-v2', ?, 'Subagent', 1765792000000, 1765792100000)").run(project);
    ocDb.prepare("INSERT INTO session_v2 VALUES ('oc-probe', NULL, ?, 'Probe', 1765792000000, 1765792100000)").run(join(root, ".gui-cloudroom", "provider-maintenance-workspace"));
    ocDb.prepare("INSERT INTO session_message VALUES ('sm1', 'oc-v2', 'user', 0, 1765792000000, ?)").run(JSON.stringify({ text: "Build OpenCode import" }));
    ocDb.prepare("INSERT INTO session_message VALUES ('sm2', 'oc-v2', 'assistant', 1, 1765792100000, ?)").run(JSON.stringify({ model: { providerID: "opencode", id: "glm-5" }, content: [{ type: "reasoning", text: "HIDDEN_REASONING" }, { type: "text", text: "OpenCode v2 reply." }] }));
    ocDb.prepare("INSERT INTO session VALUES ('oc-v1', NULL, ?, 'Old OpenCode chat', 1765791000000, 1765791100000)").run(project);
    ocDb.prepare("INSERT INTO message VALUES ('m1', 'oc-v1', 1765791000000, ?)").run(JSON.stringify({ role: "user" }));
    ocDb.prepare("INSERT INTO part VALUES ('p1', 'm1', 'oc-v1', 1765791000000, ?)").run(JSON.stringify({ type: "text", text: "Check v1 table" }));
    ocDb.prepare("INSERT INTO message VALUES ('m2', 'oc-v1', 1765791100000, ?)").run(JSON.stringify({ role: "assistant", providerID: "openrouter", modelID: "opus" }));
    ocDb.prepare("INSERT INTO part VALUES ('p2', 'm2', 'oc-v1', 1765791100000, ?)").run(JSON.stringify({ type: "text", text: "V1 works too." }));
    ocDb.close();
    await writeFile(join(ocDir, "storage", "session", "global", "oc-legacy.json"), JSON.stringify({ id: "oc-legacy", directory: project, title: "Legacy JSON chat", time: { created: 1765790000000, updated: 1765790100000 } }));
    await writeFile(join(ocDir, "storage", "message", "oc-legacy", "m1.json"), JSON.stringify({ id: "m1", role: "user", time: { created: 1765790000000 } }));
    await writeFile(join(ocDir, "storage", "part", "m1", "p1.json"), JSON.stringify({ type: "text", text: "Legacy question" }));
    await writeFile(join(ocDir, "storage", "message", "oc-legacy", "m2.json"), JSON.stringify({ id: "m2", role: "assistant", content: "Legacy answer.", time: { created: 1765790100000 } }));

    // 3. Cursor IDE + CLI fixtures (global cursorDiskKV + workspace folder map + CLI JSONL + CLI protobuf store.db + acp-sessions ignored)
    await writeFile(join(curUser, "workspaceStorage", "ws1", "workspace.json"), JSON.stringify({ folder: `file://${project}` }));
    const wsDb = new Database(join(curUser, "workspaceStorage", "ws1", "state.vscdb"));
    wsDb.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT);");
    wsDb.prepare("INSERT INTO ItemTable VALUES ('composer.composerData', ?)").run(JSON.stringify({ allComposers: [{ composerId: "cur-ide" }] }));
    wsDb.close();
    const globalDb = new Database(join(curUser, "globalStorage", "state.vscdb"));
    globalDb.exec("CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT);");
    globalDb.prepare("INSERT INTO cursorDiskKV VALUES ('composerData:empty-state-draft', ?)").run(JSON.stringify({ composerId: "empty-state-draft", fullConversationHeadersOnly: [] }));
    globalDb.prepare("INSERT INTO cursorDiskKV VALUES ('composerData:cur-ide', ?)").run(JSON.stringify({ composerId: "cur-ide", name: "Cursor IDE refactor", createdAt: 1765793000000, lastUpdatedAt: 1765793100000, fullConversationHeadersOnly: [{ bubbleId: "b1", type: 1 }, { bubbleId: "b2", type: 2 }] }));
    globalDb.prepare("INSERT INTO cursorDiskKV VALUES ('bubbleId:cur-ide:b1', ?)").run(JSON.stringify({ type: 1, text: "Refactor Cursor sidebar", createdAt: 1765793000000 }));
    globalDb.prepare("INSERT INTO cursorDiskKV VALUES ('bubbleId:cur-ide:b2', ?)").run(JSON.stringify({ type: 2, text: "Sidebar refactored.", createdAt: 1765793100000 }));
    globalDb.close();
    await writeFile(join(curCfg, "projects", "proj", "agent-transcripts", "cur-jsonl", "cur-jsonl.jsonl"), [
      { role: "user", timestamp: 1765794000000, message: { content: [{ type: "text", text: `<user_info>\nWorkspace Path: ${project}\n</user_info>\n<timestamp>Tue</timestamp>\n<user_query>\nInspect Cursor JSONL\n</user_query>` }] } },
      { role: "assistant", timestamp: 1765794100000, message: { content: [{ type: "text", text: "JSONL read cleanly." }] } },
    ].map((line) => JSON.stringify(line)).join("\n"));
    const writeStoreDb = (dir: string, id: string, name: string, userText: string, replyText: string) => {
      const db = new Database(join(dir, "store.db"));
      db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value BLOB); CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB);");
      const userId = Buffer.from("11".repeat(16), "hex");
      const replyId = Buffer.from("22".repeat(16), "hex");
      const turnId = Buffer.from("33".repeat(16), "hex");
      const rootId = "44".repeat(16);
      const userBlob = protoField(1, Buffer.from(`<user_info>\nWorkspace Path: ${project}\n</user_info>\n<user_query>\n${userText}\n</user_query>`));
      const replyBlob = protoField(1, protoField(1, Buffer.from(replyText)));
      const turnBlob = protoField(1, Buffer.concat([protoField(1, userId), protoField(2, replyId)]));
      const rootBlob = Buffer.concat([protoField(8, turnId), protoField(26, 1765795000000)]);
      db.prepare("INSERT INTO blobs VALUES (?, ?)").run(userId.toString("hex"), userBlob);
      db.prepare("INSERT INTO blobs VALUES (?, ?)").run(replyId.toString("hex"), replyBlob);
      db.prepare("INSERT INTO blobs VALUES (?, ?)").run(turnId.toString("hex"), turnBlob);
      db.prepare("INSERT INTO blobs VALUES (?, ?)").run(rootId, rootBlob);
      db.prepare("INSERT INTO meta VALUES ('0', ?)").run(Buffer.from(JSON.stringify({ agentId: id, latestRootBlobId: rootId, name, createdAt: 1765794900000 })).toString("hex"));
      db.close();
    };
    writeStoreDb(join(curCfg, "chats", "hash1", "cur-cli"), "cur-cli", "Cursor CLI store", "Decode store.db", "Decoded protobuf.");
    writeStoreDb(join(curCfg, "acp-sessions", "cur-acp"), "cur-acp", "ACP internal", "Should stay hidden", "Hidden.");
    return { project };
  }

  it("finds OpenCode chats under .local/share on Windows and still reads LocalAppData", async () => {
    await agentFixtures();
    const home = join(homedir(), ".local", "share", "opencode"), local = process.env.OPENCODE_DATA_DIR!;
    await mkdir(home, { recursive: true });
    fs.renameSync(join(local, "opencode.db"), join(home, "opencode.db"));
    for (const key of ["OPENCODE_DB", "OPENCODE_DATA_DIR", "XDG_DATA_HOME"]) vi.stubEnv(key, undefined);
    vi.stubEnv("LOCALAPPDATA", dirname(local));
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    onTestFinished(() => { Object.defineProperty(process, "platform", platform); });
    await withTestHarness(async (harness) => {
      Object.defineProperty(process, "platform", { ...platform, value: "win32" });
      const chats = async () => (await listNativeSessions(harness.deps)).filter(chat => chat.harness === "acp-opencode").map(chat => chat.id);
      expect(await chats()).toEqual(["oc-v2", "oc-v1", "oc-legacy"]);
      fs.renameSync(join(home, "opencode.db"), join(local, "opencode.db"));
      fs.renameSync(join(local, "storage"), join(home, "storage"));
      expect(await chats()).toEqual(["oc-v2", "oc-v1", "oc-legacy"]);
    });
  });

  it("imports OpenCode v2 replies from ordered text parts only when inline text is missing", async () => {
    await agentFixtures();
    const db = new Database(process.env.OPENCODE_DB!);
    db.exec(`CREATE TABLE session_part (message_id TEXT, ordinal INTEGER, data TEXT);
      INSERT INTO session_message VALUES ('sm3', 'oc-v2', 'user', 2, 1765792200000, '{"text":"What changed?"}'),
        ('sm4', 'oc-v2', 'assistant', 3, 1765792300000, '{"content":[]}');
      INSERT INTO session_part VALUES ('sm2', 0, '{"type":"text","text":"Duplicate"}'),
        ('sm4', 3, '{"type":"text","text":"Added tests."}'),
        ('sm4', 1, '{"type":"reasoning","text":"Hidden"}'),
        ('sm4', 2, '{"type":"tool","text":"Tool output"}'),
        ('sm4', 0, '{"type":"text","text":"Fixed imports."}');`);
    db.close();
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, { id: "host-import-opencode" });
      const { imported } = await importAll(harness, host.id, [{ harness: "acp-opencode", id: "oc-v2" }]);
      expect(threadMessages(harness.deps.db, imported[0]!.threadId)).toEqual([
        { role: "user", text: "Build OpenCode import" },
        { role: "agent", text: "OpenCode v2 reply." },
        { role: "user", text: "What changed?" },
        { role: "agent", text: "Fixed imports.\nAdded tests." },
      ]);
    });
  });

  it("discovers, filters, and imports Antigravity CLI, OpenCode (native fork + legacy), and Cursor (IDE + CLI)", async () => {
    const { project } = await agentFixtures();
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, { id: "host-import-agents" });
      const left: LeftOut = { skipped: [], leftOut: [] };
      const sessions = await listNativeSessions(harness.deps, undefined, left);
      expect(sessions.map(({ harness: app, id, title, cwd }) => [app, id, title, cwd]).sort((a, b) => a[1]!.localeCompare(b[1]!))).toEqual([
        ["acp-antigravity", "agy-1", "Antigravity task", project],
        ["acp-cursor", "cur-cli", "Cursor CLI store", project],
        ["acp-cursor", "cur-ide", "Cursor IDE refactor", project],
        ["acp-cursor", "cur-jsonl", "Inspect Cursor JSONL", project],
        ["acp-opencode", "oc-legacy", "Legacy JSON chat", project],
        ["acp-opencode", "oc-v1", "Old OpenCode chat", project],
        ["acp-opencode", "oc-v2", "Build OpenCode import", project],
      ]);
      expect(left.leftOut).toEqual(expect.arrayContaining([
        { harness: "acp-antigravity", reason: "from subagents", count: 1 },
        { harness: "acp-antigravity", reason: "run by a script or another app, Cloudroom included", count: 1 },
        { harness: "acp-opencode", reason: "from subagents", count: 1 },
        { harness: "acp-opencode", reason: "run by a script or another app, Cloudroom included", count: 1 },
      ]));

      // Import when acp-opencode & acp-antigravity are installed, while acp-cursor CLI is NOT installed (falls back to claude-code).
      const result = await importAll(
        harness,
        host.id,
        sessions.map(({ harness: app, id }) => ({ harness: app, id })),
        (agent) => agent !== "acp-cursor",
      );
      expect(result.skipped).toEqual([]);
      const byId = new Map(result.imported.map((item) => [item.id, item.threadId]));

      // Antigravity: text-only into acp-antigravity with full untruncated reply (no thinking leaked).
      const agyThread = getThread(harness.deps.db, byId.get("agy-1")!)!;
      expect(agyThread.providerId).toBe("acp-antigravity");
      expect(pendingImportFork(harness.deps.db, agyThread.id)).toBeNull();
      expect(threadMessages(harness.deps.db, agyThread.id)).toEqual([
        { role: "user", text: "Ship Antigravity import" },
        { role: "agent", text: "Full Antigravity answer." },
      ]);

      // OpenCode: v2 & v1 DB sessions fork natively when acp-opencode is installed; legacy JSON comes over as text.
      expect(getThread(harness.deps.db, byId.get("oc-v2")!)!.providerId).toBe("acp-opencode");
      expect(pendingImportFork(harness.deps.db, byId.get("oc-v2")!)).toEqual({ sourceProviderThreadId: "oc-v2" });
      expect(threadMessages(harness.deps.db, byId.get("oc-v2")!)).toEqual([
        { role: "user", text: "Build OpenCode import" },
        { role: "agent", text: "OpenCode v2 reply." },
      ]);
      expect(pendingImportFork(harness.deps.db, byId.get("oc-v1")!)).toEqual({ sourceProviderThreadId: "oc-v1" });
      expect(threadMessages(harness.deps.db, byId.get("oc-v1")!)).toEqual([
        { role: "user", text: "Check v1 table" },
        { role: "agent", text: "V1 works too." },
      ]);
      expect(pendingImportFork(harness.deps.db, byId.get("oc-legacy")!)).toBeNull();
      expect(threadMessages(harness.deps.db, byId.get("oc-legacy")!)).toEqual([
        { role: "user", text: "Legacy question" },
        { role: "agent", text: "Legacy answer." },
      ]);

      // Cursor (IDE + CLI JSONL + CLI protobuf): acp-cursor not installed -> falls back to claude-code as text-only.
      for (const [id, userText, replyText] of [
        ["cur-ide", "Refactor Cursor sidebar", "Sidebar refactored."],
        ["cur-jsonl", "Inspect Cursor JSONL", "JSONL read cleanly."],
        ["cur-cli", "Decode store.db", "Decoded protobuf."],
      ] as const) {
        const tid = byId.get(id)!;
        expect(getThread(harness.deps.db, tid)!.providerId).toBe("claude-code");
        expect(pendingImportFork(harness.deps.db, tid)).toBeNull();
        expect(threadMessages(harness.deps.db, tid)).toEqual([
          { role: "user", text: userText },
          { role: "agent", text: replyText },
        ]);
      }

      // Already-imported sessions do not reappear on rescan.
      expect(await listNativeSessions(harness.deps)).toEqual([]);
    });
  }, 60_000);

  // macOS asks the user before an app looks in Documents, so here every app's chats live in one.
  it.each([
    ["Claude Code, Codex, Pi, and Hermes", fixtures], ["T3 Code", t3Fixtures], ["Conductor", conductorFixtures], ["Antigravity, OpenCode, and Cursor", agentFixtures],
  ])("looks in no chat's folder until the user clicks Import: %s", async (_apps, create) => {
    const home = homedir(), platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    await mkdir(join(home, "Documents"));
    vi.stubEnv("TMPDIR", join(home, "Documents"));
    await create();
    const spies = (["existsSync", "statSync", "accessSync"] as const).map((name) => vi.spyOn(fs, name));
    syncBuiltinESMExports();
    onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); Object.defineProperty(process, "platform", platform); });
    await withTestHarness(async (harness) => {
      const list = async (value: string) => {
        Object.defineProperty(process, "platform", { ...platform, value });
        spies.forEach((spy) => spy.mockClear());
        const folders = (await listNativeSessions(harness.deps)).map(({ cwd }) => cwd);
        return { folders, looked: spies.flatMap((spy) => spy.mock.calls.map(([path]) => String(path))) };
      };
      const mac = await list("darwin"), linux = await list("linux"), folders = [...mac.folders, ...linux.folders];
      expect(mac.looked.filter((path) => folders.includes(path))).toEqual([]);
      expect(linux.looked.filter((path) => folders.includes(path))).not.toEqual([]);
    });
  });

  it("finds Antigravity chats in ~/.gemini/antigravity too, once each, own folder first (#4940)", async () => {
    const root = await mkdtemp(join(tmpdir(), "import-agy-")), gemini = join(root, ".gemini");
    const cli = join(gemini, "antigravity-cli"), app = join(gemini, "antigravity"), oldWs = join(root, "old"), newWs = join(root, "new");
    stubHome(root);
    vi.stubEnv("ANTIGRAVITY_CLI_DIR", cli);
    for (const dir of [cli, oldWs, newWs]) await mkdir(dir, { recursive: true });
    for (const id of ["agy-app", "agy-ws", "agy-retry", "agy-only-app"]) {
      await mkdir(join(app, "brain", id, ".system_generated", "logs"), { recursive: true });
      await writeFile(join(app, "brain", id, ".system_generated", "logs", "transcript.jsonl"), [
        { type: "USER_INPUT", source: "USER_EXPLICIT", content: `Task ${id}` },
        { type: "PLANNER_RESPONSE", content: `Reply ${id}` },
      ].map((line) => JSON.stringify(line)).join("\n"));
    }
    const summaries = (dir: string, rows: [string, number, string][]) => {
      const db = new Database(join(dir, "conversation_summaries.db"));
      db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, step_count INTEGER, workspace_uris TEXT, app_data_dir TEXT)");
      for (const [id, steps, ws] of rows) db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)").run(id, id, steps, JSON.stringify([pathToFileURL(ws).href]), app);
      db.close();
    };
    summaries(cli, [["agy-app", 2, oldWs], ["agy-ws", 2, oldWs], ["agy-retry", 0, oldWs], ["agy-none", 2, oldWs]]);
    summaries(app, [["agy-ws", 2, newWs], ["agy-retry", 2, newWs], ["agy-only-app", 2, newWs], ["agy-none", 2, newWs]]);
    // A CLI transcript can exist without any user messages.
    for (const id of ["agy-app", "agy-ws"]) {
      const logs = join(cli, "brain", id, ".system_generated", "logs");
      await mkdir(logs, { recursive: true });
      await writeFile(join(logs, "transcript.jsonl"), JSON.stringify({ type: "USER_INPUT", source: "SYSTEM", content: "Setup" }));
    }
    const scan = async (reasons: string[] = []) => (await antigravitySessions({ harness: "acp-antigravity", exclude: (reason) => (reasons.push(reason), null), exists: existsSync }))
      .map((chat) => [chat.id, chat.cwd]).sort((a, b) => a[0]!.localeCompare(b[0]!));
    const reasons: string[] = [];
    expect(await scan(reasons)).toEqual([["agy-app", oldWs], ["agy-only-app", newWs], ["agy-retry", newWs], ["agy-ws", newWs]]);
    expect(reasons).toEqual(["with no messages"]);
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, { id: "host-import-agy" });
      const result = await importAll(harness, host.id, [{ harness: "acp-antigravity", id: "agy-app" }]);
      expect(threadMessages(harness.deps.db, result.imported[0]!.threadId)).toEqual([{ role: "user", text: "Task agy-app" }, { role: "agent", text: "Reply agy-app" }]);
    });
    await writeFile(join(app, "conversation_summaries.db"), "not a database");
    expect((await scan()).map(([id]) => id)).toEqual(["agy-app", "agy-ws"]);
  });

  it("reads Antigravity chats kept only in conversations/<id>.db or under app_data_dir, and names those it can't read (#4940)", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "import-agy-db-"))), gemini = join(root, ".gemini"), outside = join(root, "outside");
    const cli = join(gemini, "antigravity-cli"), app = join(gemini, "antigravity"), beta = join(gemini, "antigravity-beta"), disk = join(root, "disk");
    stubHome(root);
    vi.stubEnv("ANTIGRAVITY_CLI_DIR", cli);
    for (const dir of [cli, beta, outside, disk]) await mkdir(join(dir, "conversations"), { recursive: true });
    // The app's whole folder is a link to another disk; links out of ~/.gemini through app_data_dir or a database file are never read.
    await symlink(disk, app);
    await symlink(outside, join(gemini, "linked"));
    await symlink(join(outside, "conversations", "agy-out.db"), join(cli, "conversations", "agy-dblink.db"));
    // Made-up steps in the layout of Antigravity CLI 1.5.30: f1 step type, f5 metadata (f3 source: 4 = the user), f19.f2 user text, f20.f1 reply text.
    const msg = (...parts: Buffer[]) => Buffer.concat(parts), text = (num: number, value: string) => protoField(num, Buffer.from(value));
    const meta = (source: number) => protoField(5, msg(protoField(1, protoField(1, 1767085200)), protoField(3, source)));
    const user = (value: string, source = 4) => msg(protoField(1, 14), meta(source), protoField(19, text(2, value)));
    const reply = (value?: string) => msg(protoField(1, 15), meta(2), protoField(20, msg(...(value ? [text(1, value)] : []), text(3, "THINKING_HIDDEN"), protoField(7, text(1, "TOOL_CALL")))));
    const add = (db: Database.Database, idx: number, type: number, payload: Buffer) => db.prepare("INSERT INTO steps (idx, step_type, status, step_payload, step_format) VALUES (?, ?, 3, ?, 0)").run(idx, type, payload);
    const chat = (path: string, steps: [number, Buffer][], open = false) => {
      const db = new Database(path);
      db.pragma("journal_mode = WAL");
      db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, has_subtrajectory, metadata BLOB, error_details BLOB, permissions BLOB, task_details BLOB, render_info BLOB, step_payload BLOB, step_format INTEGER)");
      steps.forEach(([type, payload], idx) => add(db, idx, type, payload));
      if (!open) db.close();
      return db;
    };
    const steps: [string, string, [number, Buffer][]][] = [
      [cli, "agy-db", [[14, user("Model-sourced", 2)], [14, user("Fix the build")], [15, reply()], [132, msg(protoField(1, 132), text(2, "TOOL_RESULT"))], [15, reply("Build fixed.")]]],
      [cli, "agy-both", [[14, user("From the database")]]],
      [beta, "agy-beta", [[14, user("Beta task")], [15, reply("Beta reply")]]],
      [outside, "agy-out", [[14, user("OUTSIDE")]]],
      [cli, "agy-garbled", [[14, Buffer.from([0x0a, 0xff])]]],
      [cli, "agy-own", [[14, user("[Cloudroom system prompt] hi")]]],
      [disk, "agy-disk", [[14, user("On another disk")]]],
      [cli, "agy-zero-db", [[14, user("Zero steps")]]],
    ];
    for (const [dir, id, rows] of steps) chat(join(dir, "conversations", `${id}.db`), rows);
    // A chat still being written: its steps sit in the -wal until Antigravity checkpoints.
    const live = chat(join(cli, "conversations", "agy-live.db"), [], true);
    onTestFinished(() => { live.close(); });
    for (const id of ["agy-bad", "agy-zero-bad"]) await writeFile(join(cli, "conversations", `${id}.db`), "not a database");
    for (const dir of [app, cli]) await writeFile(join(dir, "conversations", dir === app ? "agy-pb.pb" : "agy-zero-pb.pb"), "binary");
    const logs = join(cli, "brain", "agy-both", ".system_generated", "logs");
    await mkdir(logs, { recursive: true });
    await writeFile(join(logs, "transcript.jsonl"), JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "From the transcript" }));
    const summaries = new Database(join(cli, "conversation_summaries.db"));
    summaries.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, step_count INTEGER, app_data_dir TEXT NOT NULL DEFAULT '')");
    const rows: [string, string, number][] = [["agy-db", "antigravity-cli", 2], ["agy-both", "", 2], ["agy-beta", "antigravity-beta", 2], ["agy-out", "linked", 2], ["agy-garbled", "", 2],
      ["agy-own", "", 2], ["agy-bad", "", 2], ["agy-pb", "antigravity", 2], ["agy-disk", "antigravity", 2], ["agy-dblink", "", 2], ["agy-live", "", 2],
      // A chat with no steps is never imported, but a .pb or an unreadable database still names the reason.
      ["agy-zero-db", "", 0], ["agy-zero-bad", "", 0], ["agy-zero-pb", "", 0]];
    for (const row of rows) summaries.prepare("INSERT INTO conversation_summaries VALUES (?, NULL, ?, ?)").run(row[0], row[2], row[1]);
    summaries.close();
    const scan = async (reasons: string[] = []) => (await antigravitySessions({ harness: "acp-antigravity", exclude: (reason) => (reasons.push(reason), null), exists: existsSync }))
      .map((chat) => [chat.id, chat.title, chat.path.slice(root.length + 1)]).sort((a, b) => a[0]!.localeCompare(b[0]!));
    const reasons: string[] = [], found = [
      ["agy-beta", "Beta task", ".gemini/antigravity-beta/conversations/agy-beta.db"],
      ["agy-both", "From the transcript", ".gemini/antigravity-cli/brain/agy-both/.system_generated/logs/transcript.jsonl"],
      ["agy-db", "Fix the build", ".gemini/antigravity-cli/conversations/agy-db.db"],
      ["agy-disk", "On another disk", "disk/conversations/agy-disk.db"],
    ];
    expect(await scan(reasons)).toEqual(found);
    const pb = "saved only as Antigravity IDE .pb files, which Cloudroom can't read", bad = "with a chat database Cloudroom can't read", empty = "with no messages";
    expect(reasons.sort()).toEqual(["run by a script or another app, Cloudroom included", pb, pb, bad, bad, bad, empty, empty, empty, empty]);
    // The live chat's first message shows on the next listing, though only its -wal changed.
    add(live, 0, 14, user("Written while listing"));
    expect(await scan()).toEqual([...found, ["agy-live", "Written while listing", ".gemini/antigravity-cli/conversations/agy-live.db"]].sort((a, b) => a[0]!.localeCompare(b[0]!)));
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, { id: "host-import-agy-db" });
      const result = await importAll(harness, host.id, [{ harness: "acp-antigravity", id: "agy-db" }]);
      expect(threadMessages(harness.deps.db, result.imported[0]!.threadId)).toEqual([{ role: "user", text: "Fix the build" }, { role: "agent", text: "Build fixed." }]);
    });
    // Listing and importing leave no -wal or -shm beside a closed database.
    expect([cli, beta, disk].flatMap((dir) => fs.readdirSync(join(dir, "conversations"))).filter((name) => /-(?:wal|shm)$/.test(name) && !name.startsWith("agy-live"))).toEqual([]);
  });

  it("preserves imported history after a failed first start on a Claude-to-Codex switch and on a text-only import (#137)", async () => {
    await fixtures();
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-import-switch-137",
      });
      const result = await importAll(harness, host.id, [
        { harness: "claude-code", id: "claude-1" },
        { harness: "acp-hermes-agent", id: "h-cli" },
      ]);
      expect(result.skipped).toEqual([]);
      const byId = new Map(
        result.imported.map((entry) => [entry.id, entry.threadId]),
      );
      const claudeThreadId = byId.get("claude-1")!;
      const hermesThreadId = byId.get("h-cli")!;

      let switching = true;
      const stopResponder = (async () => {
        while (switching) {
          const stop = await waitForQueuedCommand(
            harness,
            ({ command }) => command.type === "thread.stop",
            100,
          ).catch(() => null);
          if (stop?.command.type === "thread.stop") {
            await reportQueuedCommandSuccess(harness, stop, {
              providerCheckpointId: null,
            });
          }
        }
      })();
      await switchThreadHarness(harness.deps, claudeThreadId, {
        providerId: "codex",
        model: "gpt-5",
      });
      switching = false;
      await stopResponder;

      const postEvents = (envelopes: HostDaemonEventEnvelope[]) =>
        harness.app.request("/internal/session/events", {
          method: "POST",
          headers: internalAuthHeaders(harness),
          body: JSON.stringify({
            sessionId: session.id,
            eventGroups: groupHostDaemonEvents(envelopes),
          }),
        });
      const textOf = (input: readonly { type: string; text?: string }[]) =>
        input
          .filter((part) => part.type === "text")
          .map((part) => part.text ?? "")
          .join("\n");

      // Switched Claude -> Codex thread: first turn fails after turn/started without acceptance.
      const codexThread = getThread(harness.deps.db, claudeThreadId)!;
      const reply = listEvents(harness.db, { threadId: claudeThreadId }).find((row) => row.type === "item/completed")!;
      expect(await nativeForkPoint(harness.deps, { sourceThread: codexThread, sourceSeqEnd: reply.sequence })).toBeNull();
      const codexEnv = getEnvironment(
        harness.deps.db,
        codexThread.environmentId!,
      )!;
      await sendThreadMessage(harness.deps, {
        environment: codexEnv,
        payload: {
          input: textInput("First Codex attempt"),
          mode: "start",
          model: "gpt-5",
          permissionMode: "full",
          reasoningLevel: "medium",
          serviceTier: "default",
        },
        thread: codexThread,
        trigger: "user",
      });
      const codexStart1 = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.start" &&
          command.threadId === claudeThreadId,
      );
      if (codexStart1.command.type !== "thread.start") {
        throw new Error("Expected thread.start");
      }
      expect(textOf(codexStart1.command.input)).toContain("Refactor the API");
      await reportQueuedCommandSuccess(harness, codexStart1, {
        providerThreadId: "codex-import-1",
      });
      expect(
        (
          await postEvents([
            {
              threadId: claudeThreadId,
              event: {
                threadId: claudeThreadId,
                providerThreadId: "codex-import-1",
                scope: turnScope("t1"),
                type: "turn/started",
              },
            } as HostDaemonEventEnvelope,
            {
              threadId: claudeThreadId,
              event: {
                threadId: claudeThreadId,
                providerThreadId: "codex-import-1",
                scope: turnScope("t1"),
                type: "turn/completed",
                status: "failed",
                error: { message: "Auth failed" },
              },
            } as HostDaemonEventEnvelope,
          ])
        ).status,
      ).toBe(200);

      // Next message still receives the imported Claude history seed once.
      await sendThreadMessage(harness.deps, {
        environment: codexEnv,
        payload: {
          input: textInput("Second Codex attempt"),
          mode: "start",
          model: "gpt-5",
          permissionMode: "full",
          reasoningLevel: "medium",
          serviceTier: "default",
        },
        thread: getThread(harness.deps.db, claudeThreadId)!,
        trigger: "user",
      });
      const codexSubmit2 = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "turn.submit" && command.threadId === claudeThreadId,
      );
      if (codexSubmit2.command.type !== "turn.submit") {
        throw new Error("Expected turn.submit");
      }
      expect(textOf(codexSubmit2.command.input)).toContain("Refactor the API");
      expect(
        codexSubmit2.command.input.filter(
          (part) =>
            part.type === "localFile" &&
            part.name === "conversation-history.md",
        ),
      ).toHaveLength(1);
      await reportQueuedCommandSuccess(harness, codexSubmit2, {
        appliedAs: "new-turn",
      });
      const req2 = listEvents(harness.deps.db, {
        threadId: claudeThreadId,
        limit: 100,
      })
        .filter((row) => row.type === "client/turn/requested")
        .at(-1)!;
      const req2Id = (JSON.parse(req2.data) as { requestId: string }).requestId;
      expect(
        (
          await postEvents([
            {
              threadId: claudeThreadId,
              event: {
                threadId: claudeThreadId,
                providerThreadId: "codex-import-1",
                scope: turnScope("t2"),
                type: "turn/started",
              },
            } as HostDaemonEventEnvelope,
            {
              threadId: claudeThreadId,
              event: {
                threadId: claudeThreadId,
                providerThreadId: "codex-import-1",
                scope: turnScope("t2"),
                type: "turn/input/accepted",
                clientRequestId: req2Id,
              },
            } as HostDaemonEventEnvelope,
            {
              threadId: claudeThreadId,
              event: {
                threadId: claudeThreadId,
                providerThreadId: "codex-import-1",
                scope: turnScope("t2"),
                type: "turn/completed",
                status: "completed",
              },
            } as HostDaemonEventEnvelope,
          ])
        ).status,
      ).toBe(200);
      expect(
        pendingHarnessSwitchSeed(harness.deps.db, claudeThreadId),
      ).toBeNull();

      // Text-only Hermes import also retains its history seed after a failed unaccepted first start.
      const hermesThread = getThread(harness.deps.db, hermesThreadId)!;
      const hermesEnv = getEnvironment(
        harness.deps.db,
        hermesThread.environmentId!,
      )!;
      await sendThreadMessage(harness.deps, {
        environment: hermesEnv,
        payload: {
          input: textInput("First Hermes attempt"),
          mode: "start",
          model: "default",
          permissionMode: "full",
          reasoningLevel: "medium",
          serviceTier: "default",
        },
        thread: hermesThread,
        trigger: "user",
      });
      const hermesStart1 = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.start" &&
          command.threadId === hermesThreadId,
      );
      await reportQueuedCommandSuccess(harness, hermesStart1, {
        providerThreadId: "hermes-1",
      });
      expect(
        (
          await postEvents([
            {
              threadId: hermesThreadId,
              event: {
                threadId: hermesThreadId,
                providerThreadId: "hermes-1",
                scope: turnScope("h1"),
                type: "turn/started",
              },
            } as HostDaemonEventEnvelope,
            {
              threadId: hermesThreadId,
              event: {
                threadId: hermesThreadId,
                providerThreadId: "hermes-1",
                scope: turnScope("h1"),
                type: "turn/completed",
                status: "failed",
                error: { message: "Init error" },
              },
            } as HostDaemonEventEnvelope,
          ])
        ).status,
      ).toBe(200);
      expect(
        pendingHarnessSwitchSeed(harness.deps.db, hermesThreadId),
      ).not.toBeNull();
      await sendThreadMessage(harness.deps, {
        environment: hermesEnv,
        payload: {
          input: textInput("Second Hermes attempt"),
          mode: "start",
          model: "default",
          permissionMode: "full",
          reasoningLevel: "medium",
          serviceTier: "default",
        },
        thread: getThread(harness.deps.db, hermesThreadId)!,
        trigger: "user",
      });
      const hermesSubmit2 = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "turn.submit" && command.threadId === hermesThreadId,
      );
      if (hermesSubmit2.command.type !== "turn.submit") {
        throw new Error("Expected turn.submit");
      }
      expect(textOf(hermesSubmit2.command.input)).toContain("Plan the deploy");
      expect(
        hermesSubmit2.command.input.filter(
          (part) =>
            part.type === "localFile" &&
            part.name === "conversation-history.md",
        ),
      ).toHaveLength(1);
    });
  }, 60_000);
});
