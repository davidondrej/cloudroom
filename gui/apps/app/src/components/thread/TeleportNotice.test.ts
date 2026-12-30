// @vitest-environment jsdom
import { COMPUTER_TITLE, type Thread } from "@cloudroom/domain";
import { fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { ProjectCopyNotice } from "./ProjectCopyNotice";
import { teleportLocalSteps } from "./TeleportNotice";

vi.mock("@/hooks/queries/cloudroom-queries", () => ({ useRetryProjectCopy: () => ({}) }));
vi.mock("@/hooks/useHostDaemon", () => ({ useThisComputer: () => "this PC" }));

it("dismisses a copy error during teleport even with full storage and still shows a later warning (#4923)", ({ onTestFinished }) => {
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("Full", "QuotaExceededError"); });
  onTestFinished(() => write.mockRestore());
  const thread = {
    id: "thr_1",
    teleport: { id: "move", owner: "thr_1", phase: "complete", completed: 1, total: 1 },
    projectCopy: { phase: "error", error: "ENOENT", completed: 0, total: 0 },
  } as Thread;
  const view = render(createElement(ProjectCopyNotice, { thread }));
  expect(screen.getByText("Files didn't copy")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(screen.queryByRole("status")).toBeNull();
  const projectCopy = { phase: "complete", warning: "Skipped hooks", completed: 1, total: 1 } as const;
  view.rerender(createElement(ProjectCopyNotice, { thread: { ...thread, projectCopy } }));
  expect(screen.getByText("Skipped hooks")).toBeTruthy();
  view.unmount();
});

describe("teleportLocalSteps", () => {
  it("switches to this PC on Windows and this Mac or computer elsewhere", () => {
    expect(teleportLocalSteps("this PC").at(-1)).toEqual(["switching", "Switch to PC"]);
    expect(teleportLocalSteps("this Mac").at(-1)).toEqual(["switching", `Switch to ${COMPUTER_TITLE}`]);
  });
});
