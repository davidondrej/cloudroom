import type {
  ThreadTimelineViewRow,
  TimelineWorkSummaryChild,
} from "@cloudroom/thread-view";
import { expect, it } from "vitest";
import { timelineRowRenderSignature as signature } from "../../src/timeline/row-signature.js";

const row = {
  id: "row",
  threadId: "thr",
  turnId: null,
  sourceSeqStart: 1,
  sourceSeqEnd: 1,
  startedAt: 1,
  createdAt: 1,
  status: "pending",
} as const;
const tool = (toolName: string, output = "") =>
  ({
    ...row,
    kind: "work",
    workKind: "tool",
    callId: "call",
    toolName,
    toolArgs: null,
    output,
    completedAt: null,
    approvalStatus: null,
  }) satisfies TimelineWorkSummaryChild;
const bundle = (child: TimelineWorkSummaryChild): ThreadTimelineViewRow => ({
  ...row,
  kind: "bundle-summary",
  children: [child],
});

it("changes when something the row draws changes, also in a child", () => {
  const [edit, read] = [tool("Edit"), tool("Read")];
  expect(signature(edit)).not.toBe(signature(read));
  expect(signature(bundle(edit))).not.toBe(signature(bundle(read)));
});

it("ignores tool output, which can be megabytes", () => {
  expect(signature(tool("Read", "long text"))).toBe(signature(tool("Read")));
});
