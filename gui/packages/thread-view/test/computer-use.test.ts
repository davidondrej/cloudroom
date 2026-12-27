import { describe, expect, it } from "vitest";
import type {
  TimelineCommandWorkRow,
  TimelineDelegationWorkRow,
  TimelineRow,
  TimelineSystemRow,
  TimelineToolWorkRow,
} from "@cloudroom/server-contract";
import {
  analyzeComputerUseChapter,
  buildTimelineRowTitle,
  buildTimelineViewRows,
  findActiveComputerUseChapterId,
  isMacRemoteCommandRow,
  parseComputerUseRow,
  type TimelineWorkSummaryRow,
} from "../src/index.js";

let seq = 1;
const base = () => {
  const n = seq++;
  return {
    id: `row_${n}`,
    threadId: "thr_cu",
    turnId: "turn_1",
    sourceSeqStart: n,
    sourceSeqEnd: n,
    startedAt: 1_000 + n * 1_000,
    createdAt: 2_000 + n * 1_000,
  };
};

function cmdRow(
  command: string,
  overrides: Partial<TimelineCommandWorkRow> = {},
): TimelineCommandWorkRow {
  const b = base();
  return {
    ...b,
    kind: "work",
    workKind: "command",
    callId: `call_${b.id}`,
    status: "completed",
    command,
    cwd: null,
    source: null,
    output: "",
    exitCode: 0,
    completedAt: b.createdAt,
    approvalStatus: null,
    activityIntents: [],
    ...overrides,
  };
}

function toolRow(
  toolName: string,
  toolArgs: TimelineToolWorkRow["toolArgs"] = {},
  overrides: Partial<TimelineToolWorkRow> = {},
): TimelineToolWorkRow {
  const b = base();
  return {
    ...b,
    kind: "work",
    workKind: "tool",
    callId: `call_${b.id}`,
    status: "completed",
    toolName,
    toolArgs,
    output: "",
    completedAt: b.createdAt,
    approvalStatus: null,
    ...overrides,
  };
}

function reasoningRow(
  detail: string,
  status: "pending" | "completed" = "completed",
): Extract<TimelineSystemRow, { systemKind: "operation" }> {
  const b = base();
  return {
    ...b,
    kind: "system",
    systemKind: "operation",
    operationKind: "reasoning",
    status,
    title: status === "pending" ? "Thinking…" : "Thought",
    detail,
    completedAt: status === "completed" ? b.createdAt : null,
  };
}

describe("computer-use parsing and chapters", () => {
  it("reads computer use through a system shell, never through the agent's own shell", () => {
    const viaSystemShell = cmdRow(
      `/bin/zsh -lc 'room-cli computer-use call list_apps {}'`,
    );
    const viaOwnShell = cmdRow(
      `./tools/zsh -lc 'room-cli computer-use call list_apps {}'`,
    );
    expect(parseComputerUseRow(viaSystemShell)).not.toBeNull();
    expect(parseComputerUseRow(viaOwnShell)).toBeNull();
  });

  it("resolves app names from list_apps and window titles from Cua's real title key", () => {
    const rows = buildTimelineViewRows([
      cmdRow("room-cli computer-use call list_apps '{}'", {
        output: JSON.stringify({
          apps: [
            { pid: 101, name: "Finder", bundle_id: "com.apple.finder" },
            { pid: 59736, name: "Brave Browser", bundle_id: "com.brave.Browser" },
          ],
        }),
      }),
      cmdRow(`room-cli computer-use call list_windows '{"pid": 59736}'`, {
        output: JSON.stringify({
          windows: [
            { window_id: 90583, pid: 59736, title: "Polar Billing" },
          ],
        }),
      }),
      cmdRow(`room-cli computer-use call get_window_state '{"pid": 59736, "window_id": 90583}'`, {
        output: JSON.stringify({ title: "Polar Billing", snapshot_id: "s1" }),
      }),
      cmdRow(`room-cli computer-use call click '{"pid": 59736, "element_token": "s1:4"}' --purpose "Save changes"`),
    ]);

    expect(rows).toHaveLength(1);
    const summary = rows[0] as TimelineWorkSummaryRow;
    const chapter = analyzeComputerUseChapter(summary);
    expect(chapter).not.toBeNull();
    expect(chapter!.appName).toBe("Brave");
    expect(chapter!.windowTitle).toBe("Polar Billing");
    expect(chapter!.headline).toBe("Used Brave — Polar Billing");
    expect(chapter!.visibleItems.map((i) => `${i.action?.completedLabel} ${i.action?.target}`)).toEqual([
      "Checked running apps",
      "Checked Brave windows",
      "Inspected Brave — Polar Billing",
      "Clicked Save changes",
    ]);
  });

  it("labels Cua 0.86's click, key and browser shapes", () => {
    const label = (call: string) => {
      const action = parseComputerUseRow(cmdRow(`room-cli computer-use call ${call}`));
      return `${action?.completedLabel} ${action?.target}`;
    };
    expect(label(`click '{"pid":7,"element_token":"s1:2","count":2}'`)).toBe("Double-clicked element");
    expect(label(`click '{"pid":7,"x":5,"y":5,"button":"right"}'`)).toBe("Right-clicked element");
    expect(label(`click '{"pid":7,"x":5,"y":5,"button":"none"}'`)).toBe("Pointed at element");
    expect(label(`press_key '{"pid":7,"key":"s","modifiers":["cmd"]}'`)).toBe("Pressed cmd+s");
    expect(label(`browser_cdp '{"target_id":"bt1","tab_id":"t1","method":"Page.navigate","params":{"url":"https://example.com/a"}}'`)).toMatch(/^Opened example\.com/);
    expect(parseComputerUseRow(cmdRow(`room-cli computer-use call set_agent_cursor '{"enabled":false}'`))?.isLowNoise).toBe(true);
    expect(label(`get_desktop_state '{"metadata_only":"display"}'`)).toBe("Checked screen size");
    expect(label(`get_desktop_state '{"metadata_only":"pointer"}'`)).toBe("Checked pointer");
    expect(label(`get_desktop_state '{}'`)).toBe("Inspected screen");
  });

  it("keeps chapter active while a streaming pending reasoning row trails it (#1)", () => {
    const viewRows = buildTimelineViewRows([
      cmdRow(`room-cli computer-use call get_window_state '{"pid": 59736}'`),
      cmdRow(`room-cli computer-use call click '{"pid": 59736}' --purpose "Continue"`),
      reasoningRow("Checking the next button...", "pending"),
    ]);

    expect(viewRows).toHaveLength(2);
    const bundle = viewRows[0] as TimelineWorkSummaryRow;
    expect(findActiveComputerUseChapterId(viewRows)).toBe(bundle.id);

    // Once a non-CU work row follows, the chapter is no longer active.
    const displaced = buildTimelineViewRows([
      cmdRow(`room-cli computer-use call get_window_state '{"pid": 59736}'`),
      cmdRow(`room-cli computer-use call click '{"pid": 59736}' --purpose "Continue"`),
      cmdRow("pnpm test"),
    ]);
    expect(findActiveComputerUseChapterId(displaced)).toBeNull();
  });

  it("does not mislabel mixed coding steps containing only setup/status CU checks (#2)", () => {
    const closed = buildTimelineViewRows(
      [
        cmdRow("room-cli computer-use status"),
        cmdRow("room-cli computer-use tools"),
        cmdRow("pnpm test"),
        cmdRow("git commit -m 'fix'"),
      ],
      { closedScope: true },
    );

    expect(closed).toHaveLength(1);
    expect(analyzeComputerUseChapter(closed[0] as TimelineWorkSummaryRow)).toBeNull();
  });

  it("bails out of chapter mode when a closed step also includes non-command/tool rows like delegations (#3)", () => {
    const b = base();
    const delegation: TimelineDelegationWorkRow = {
      ...b,
      kind: "work",
      workKind: "delegation",
      callId: `call_${b.id}`,
      childRef: null,
      background: false,
      status: "completed",
      toolName: "Task",
      description: "Review patch",
      subagentType: "research",
      output: "Looks good",
      completedAt: b.createdAt,
      childRows: [],
    };
    const closed = buildTimelineViewRows(
      [
        cmdRow(`room-cli computer-use call get_window_state '{"pid": 59736}'`),
        cmdRow(`room-cli computer-use call click '{"pid": 59736}'`),
        delegation,
      ] as TimelineRow[],
      { closedScope: true },
    );

    expect(closed).toHaveLength(1);
    expect(analyzeComputerUseChapter(closed[0] as TimelineWorkSummaryRow)).toBeNull();
  });

  // `mac` is the old name of `local`.
  it.each(["local", "mac"])("labels %s computer-use actions and chapters with on your computer (#4)", (name) => {
    const single = cmdRow(
      `room-cli ${name} computer-use call click '{"pid": 59736}' --purpose "Send"`,
    );
    const title = buildTimelineRowTitle(single, {
      summaryStyle: "bundle",
      workStyle: "default",
    });
    expect(title.plain).toBe(`Clicked Send on your computer`);

    const bundled = buildTimelineViewRows([
      cmdRow(`room-cli ${name} computer-use call launch_app '{"bundle_id": "com.brave.Browser"}'`),
      cmdRow(`room-cli ${name} computer-use call click '{"pid": 59736}' --purpose "Send"`),
    ]);
    const chapter = analyzeComputerUseChapter(bundled[0] as TimelineWorkSummaryRow);
    expect(chapter?.onMac).toBe(true);
    expect(chapter?.headline).toBe(`Used Brave on your computer`);
  });

  it.each(["local", "mac"])("preserves %s remote command detection after timeout prefixes and pipes (#6)", (name) => {
    expect(
      isMacRemoteCommandRow(cmdRow(`timeout 400 room-cli ${name} run 'pnpm test'`)),
    ).toBe(true);
    expect(
      isMacRemoteCommandRow(cmdRow(`cat script.sh | room-cli ${name} run --stdin 'sh'`)),
    ).toBe(true);
    expect(
      isMacRemoteCommandRow(cmdRow(`git grep "room-cli ${name} run" gui/`)),
    ).toBe(false);
  });

  it.each(["local", "mac"])("parses browser-harness Python heredocs through %s, ignores --purpose inside JSON, and folds call --help (#9)", (name) => {
    const bhClick = cmdRow(
      `browser-harness <<'PY'\nnew_tab("https://dashboard.polar.sh/billing")\nclick("Add Cloud Credits")\nPY`,
    );
    const parsedClick = parseComputerUseRow(bhClick);
    expect(parsedClick?.completedLabel).toBe("Clicked");
    expect(parsedClick?.target).toBe('"Add Cloud Credits"');
    expect(parsedClick?.glyph).toBe("Cursor");

    const bhNav = cmdRow(
      `room-cli ${name} run --write --stdin 'browser-harness' <<'PY'\nnew_tab("https://dashboard.polar.sh/billing")\nwait_for_load()\nPY`,
    );
    const parsedNav = parseComputerUseRow(bhNav);
    expect(parsedNav?.onMac).toBe(true);
    expect(parsedNav?.completedLabel).toBe("Opened");
    expect(parsedNav?.target).toBe("dashboard.polar.sh/billing");

    const bhInspect = cmdRow(`browser-harness <<'PY'\nprint(page_info())\nPY`);
    expect(parseComputerUseRow(bhInspect)?.completedLabel).toBe("Inspected");

    const jsonPurpose = cmdRow(
      `room-cli computer-use call type_text '{"pid": 59736, "text": "run with --purpose flag"}'`,
    );
    const parsedJsonPurpose = parseComputerUseRow(jsonPurpose);
    expect(parsedJsonPurpose?.purpose).toBeNull();
    expect(parsedJsonPurpose?.target).toBe('"run with --purpose flag"');

    const callHelp = cmdRow("room-cli computer-use call --help");
    const parsedHelp = parseComputerUseRow(callHelp);
    expect(parsedHelp?.isLowNoise).toBe(true);
    expect(parsedHelp?.target).toBe("computer use help");
  });

  it("formats Antigravity CommandLine/toolSummary rows and folds manage_task/sleep inside CU chapters", () => {
    const viewRows = buildTimelineViewRows([
      toolRow("run_command", {
        CommandLine: `room-cli mac computer-use call get_window_state '{"pid": 59736}'`,
        toolSummary: "Inspect Polar window",
      }),
      toolRow("Run manage_task", { Action: "status", TaskId: "task-1" }),
      toolRow("run_command", {
        CommandLine: "sleep 3",
        WaitMsBeforeAsync: 5000,
        toolSummary: "Wait for window",
      }),
      toolRow("run_command", {
        CommandLine: `room-cli mac computer-use call type_text '{"pid": 59736, "text": "500"}'`,
        toolSummary: "Type 500 credits",
      }),
    ]);

    expect(viewRows).toHaveLength(1);
    const chapter = analyzeComputerUseChapter(viewRows[0] as TimelineWorkSummaryRow);
    expect(chapter?.actionCount).toBe(2);
    expect(chapter?.visibleItems.map((i) => `${i.action?.completedLabel} ${i.action?.target}`)).toEqual([
      "Inspected window",
      'Typed "500"',
    ]);
  });
});
