import { expect, it } from "vitest";
import { cloudItemEvent, turnScope } from "@cloudroom/domain";
import { commandLabel, commandOf, commandSpans, readCommands, splitCredits, type StartedCommand } from "../../src/services/cloudroom/thread-credits.js";
import { seedEvent, seedHost, seedProjectWithSource, seedThread } from "../helpers/seed.js";
import { withTestHarness } from "../helpers/test-app.js";

const MIN = 60_000, T = 1_800_000_000_000;
const commands = (started: StartedCommand[], ended: [string, number][] = [], turnEnds: [string, number][] = [], currentTurn: string | null = null) =>
  ({ started, ended: new Map(ended), turnEnds: new Map(turnEnds), currentTurn });

it("ends an interrupted command with its turn, so it never takes a later turn's credits", () => {
  const spans = commandSpans(commands([
    { item: "a", turn: "t1", at: T, command: "pnpm test" }, // interrupted: no end of its own; t1 ended
    { item: "b", turn: "t0", at: T - 10 * MIN, command: "cargo build" }, // its turn never ended and isn't current: dropped
    { item: "c", turn: "t2", at: T + 5 * MIN, command: "tsx fuzz.ts" }, // still running in the working turn
  ], [], [["t1", T + MIN]], "t2"), true, T + 7 * MIN);
  expect(spans).toEqual([
    { start: T, end: T + MIN, name: "pnpm test" },
    { start: T + 5 * MIN, end: T + 7 * MIN, name: "tsx fuzz.ts" },
  ]);
  const split = splitCredits(30, [[T + MIN, 60_000], [T + 6 * MIN, 60_000], [T + 7 * MIN, 60_000]], spans);
  expect(split.rows).toEqual([{ name: "tsx fuzz.ts", credits: 20, ms: 2 * MIN }, { name: "pnpm test", credits: 10, ms: MIN }]);
});

it("keeps the billed total when no CPU minutes have arrived yet", () => {
  expect(splitCredits(110, [], [])).toEqual({ credits: 110, pending: true, rows: [] });
  expect(splitCredits(0.2, [[T, 1000]], [])).toEqual({ credits: 0, pending: false, rows: [] });
});

it("shows rows that add up to the total", () => {
  const minutes: [number, number][] = [[T + MIN, 1000], [T + 2 * MIN, 1000], [T + 3 * MIN, 1000]];
  const spans = [0, 1, 2].map((i) => ({ start: T + i * MIN, end: T + (i + 1) * MIN, name: `tool${i}` }));
  const two = splitCredits(2, minutes, spans);
  expect(two.rows.reduce((sum, row) => sum + row.credits, 0)).toBe(2);
  const many = splitCredits(110, Array.from({ length: 9 }, (_, i) => [T + (i + 1) * MIN, 1000 + i * 137] as [number, number]),
    Array.from({ length: 9 }, (_, i) => ({ start: T + i * MIN, end: T + (i + 1) * MIN, name: `step${i}` })));
  expect(many.rows).toHaveLength(5);
  expect(many.rows.at(-1)).toMatchObject({ name: "5 more commands", rest: true });
  expect(many.rows.reduce((sum, row) => sum + row.credits, 0)).toBe(110);
});

it("splits a minute shared by two commands by how long each ran", () => {
  const split = splitCredits(40, [[T + MIN, 60_000]], [
    { start: T, end: T + 45_000, name: "vitest" },
    { start: T + 45_000, end: T + MIN, name: "tsc" },
  ]);
  expect(split.rows).toEqual([{ name: "vitest", credits: 30, ms: 45_000 }, { name: "tsc", credits: 10, ms: 15_000 }]);
});

it("labels a command by its program and what it runs, never its other arguments", () => {
  expect(commandLabel("/bin/bash -lc 'cd gui && pnpm exec vitest run src'")).toBe("vitest");
  expect(commandLabel("API_KEY=secret timeout 60 node scripts/run.js --token abc")).toBe("node run.js");
  expect(commandLabel("corepack pnpm install --frozen-lockfile")).toBe("pnpm install");
  expect(commandLabel("curl -H 'Authorization: Bearer xyz' https://example.com")).toBe("curl");
  expect(commandLabel(`PGPASSWORD="my secret" psql -h db`)).toBe("psql");
  expect(commandLabel("make TOKEN=abc deploy")).toBe("make");
  expect(commandLabel(`TOKEN="unclosed secret`)).toBe("shell");
  expect(commandLabel("source .env && PGPASSWORD=my\\ fakepass psql")).toBe("psql");
  expect(commandLabel(`bash -c "export PGPASSWORD=\\"one;fakepass here\\" && psql"`)).toBe("psql");
  expect(commandLabel("npm exec --//registry.npmjs.org/:_authToken=DEMO -- tsc")).toBe("npm"); // the exec shortcut is gated too
  expect(commandLabel("npm exec --/secret/token -- tsc")).toBe("npm"); // options with slashes never leak their tail
  expect(commandLabel("make -C./backend test")).toBe("make");
  expect(commandLabel("git -C/home/user/secret-repo status")).toBe("git");
  expect(commandLabel('python3 "scripts/train.py" --lr 1e-4')).toBe("python3 train.py");
  expect(commandLabel('python3 "$SECRET_DIR/train.py"')).toBe("python3");
  expect(commandLabel('python3 "my secret"')).toBe("python3");
  expect(commandLabel("sudo -u postgres psql")).toBe("psql");
  expect(commandLabel("timeout -k 5s 30s pytest")).toBe("pytest");
});

it("labels a chain by the command after its setup steps, and python -m or uv run by what they run (#5791)", () => {
  expect(commandLabel("git fetch origin && python -m pytest -q")).toBe("pytest");
  expect(commandLabel("git fetch -q; git checkout x && pytest")).toBe("pytest");
  expect(commandLabel("cd x || exit 1; export K=v\nuv run --with httpx python -u -m http.server")).toBe("http.server");
  expect(commandLabel("git fetch && bash -lc 'pnpm test'")).toBe("pnpm test");
  expect(commandLabel("mkdir -p out && git fetch https://user:token@host/r.git")).toBe("git fetch"); // only setup: the last step
  expect(commandLabel("git fetch 'a && b' && pytest")).toBe("pytest");
  expect(commandLabel("export X=$(cat a; b) && pytest")).toBe("pytest");
  expect(commandLabel("export X=$(unclosed && pytest")).toBe("export"); // unsure where the step ends: the first step
  expect(commandLabel(`cd "$(pwd)/x" && pytest`)).toBe("pytest");
  expect(commandLabel("set -euo pipefail; git fetch && \\\npython -m pytest>/tmp/results.log; echo done")).toBe("pytest");
  expect(commandLabel("uv run pytest; echo done")).toBe("pytest");
  expect(commandLabel("python -c 'import x; x.run()'")).toBe("python");
  expect(commandLabel("uv run --env-file .env pytest")).toBe("uv run");
});

it("extracts shell commands across harness argument shapes (Antigravity CommandLine, command, cmd) and ignores non-shell tools", () => {
  expect(commandOf(JSON.stringify({ item: { type: "commandExecution", command: "cargo test" } }))).toBe("cargo test");
  expect(commandOf(JSON.stringify({ item: { type: "toolCall", tool: "Bash", arguments: { command: "pnpm test" } } }))).toBe("pnpm test");
  expect(commandOf(JSON.stringify({ item: { type: "toolCall", tool: "run_command", arguments: { CommandLine: "python3 train.py" } } }))).toBe("python3 train.py");
  expect(commandOf(JSON.stringify({ item: { type: "toolCall", tool: "run_command", arguments: { command: "  ", CommandLine: "pytest -q" } } }))).toBe("pytest -q");
  expect(commandOf(JSON.stringify({ item: { type: "toolCall", tool: "exec", arguments: { commandLine: "go test ./..." } } }))).toBe("go test ./...");
  expect(commandOf(JSON.stringify({ item: { type: "toolCall", tool: "exec", arguments: { command_line: "make build" } } }))).toBe("make build");
  expect(commandOf(JSON.stringify({ item: { type: "toolCall", tool: "exec_command", arguments: { cmd: "git status" } } }))).toBe("git status");
  expect(commandOf(JSON.stringify({ item: { type: "toolCall", tool: "read_file", arguments: { Path: "/code/a.ts" } } }))).toBeNull();
  expect(commandOf(JSON.stringify({ item: { type: "toolCall", tool: "bad", arguments: ["not", "object"] } }))).toBeNull();
  expect(commandOf("not json")).toBeNull();
});

it("reads Antigravity CommandLine and late-arriving completed arguments from stored events", async () => {
  await withTestHarness(async (harness) => {
    const host = seedHost(harness.deps);
    const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
    const thread = seedThread(harness.deps, { projectId: project.id, providerId: "acp-antigravity" });
    const base = { threadId: thread.id, providerThreadId: "native-1", scope: turnScope("req_1") };
    const put = (seq: number, at: number, event: Record<string, unknown>) =>
      seedEvent(harness.deps, { threadId: thread.id, sequence: seq, createdAt: at, scope: turnScope("req_1"), type: event.type as never, data: event as never });
    // Antigravity run_command with CommandLine on item/started.
    put(1, T, cloudItemEvent("item_started", { harness: "antigravity", request_id: "req_1", item_id: "c1", tool: { toolCallId: "c1", title: "Run tests", kind: "execute", status: "in_progress", rawInput: { CommandLine: "pnpm exec vitest run src" } } }, base, "req_1:c1")!);
    put(2, T + MIN, cloudItemEvent("item_completed", { harness: "antigravity", request_id: "req_1", item_id: "c1", tool: { toolCallId: "c1", title: "Run tests", kind: "execute", status: "completed", rawInput: { CommandLine: "pnpm exec vitest run src" } } }, base, "req_1:c1")!);
    // Streamed-args ACP tool (e.g. Kimi): arguments absent on item/started, present on item/completed.
    put(3, T + MIN, cloudItemEvent("item_started", { harness: "kimi", request_id: "req_1", item_id: "c2", tool: { toolCallId: "c2", title: "Bash", kind: "execute", status: "in_progress" } }, base, "req_1:c2")!);
    put(4, T + 2 * MIN, cloudItemEvent("item_completed", { harness: "kimi", request_id: "req_1", item_id: "c2", tool: { toolCallId: "c2", title: "Bash", kind: "execute", status: "completed", rawInput: { command: "cargo test" } } }, base, "req_1:c2")!);
    // Non-shell tool call: ignored.
    put(5, T + 2 * MIN, cloudItemEvent("item_started", { harness: "antigravity", request_id: "req_1", item_id: "c3", tool: { toolCallId: "c3", title: "Read file", kind: "read", status: "in_progress", rawInput: { Path: "/code/x.ts" } } }, base, "req_1:c3")!);
    put(6, T + 3 * MIN, cloudItemEvent("item_completed", { harness: "antigravity", request_id: "req_1", item_id: "c3", tool: { toolCallId: "c3", title: "Read file", kind: "read", status: "completed", rawInput: { Path: "/code/x.ts" } } }, base, "req_1:c3")!);

    const spans = commandSpans(readCommands(harness.db, thread.id, T - MIN), false, T + 3 * MIN);
    expect(spans).toEqual([
      { start: T, end: T + MIN, name: "vitest" },
      { start: T + MIN, end: T + 2 * MIN, name: "cargo test" },
    ]);
    const split = splitCredits(30, [[T + MIN, 60_000], [T + 2 * MIN, 60_000], [T + 3 * MIN, 60_000]], spans);
    expect(split.rows).toEqual([
      { name: "vitest", credits: 10, ms: MIN },
      { name: "cargo test", credits: 10, ms: MIN },
      { name: "No command running", credits: 10, ms: null },
    ]);
  });
});
