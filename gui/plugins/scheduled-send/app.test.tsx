// @vitest-environment jsdom
// Frontend tests: the registration shape the host reads, and the plus-menu →
// dialog → composer-submit → clear flow that is the whole interaction.
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@cloudroom/plugin-sdk/testing/app";
import type {
  PluginComposerApi,
  PluginComposerScope,
} from "@cloudroom/plugin-sdk/app";

// jsdom omits this browser method; Radix uses it when opening the time picker.
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

// Load through the thunk so the test runtime is installed before app.tsx binds
// `definePluginApp`; pull the pure helpers from the same evaluation.
const app = await loadPluginApp(() => import("./app"));
const { composerScopeKey, openSendLater, resetSendLaterState } =
  await import("./app");

const customization = app.composerCustomizations[0]!;
const plusMenuItem = customization.plusMenu![0]!;
const picker = customization.banners![0]!;

const HOUR_MS = 60 * 60 * 1000;

function composerView(overrides: {
  scope?: PluginComposerScope;
  text?: string;
  isEmpty?: boolean;
  attachmentCount?: number;
  isSubmitting?: boolean;
}): PluginComposerApi {
  const text = overrides.text ?? "ship the release notes";
  return {
    scope: overrides.scope ?? { kind: "thread", threadId: "thr_scope" },
    layout: "expanded",
    text,
    isEmpty: overrides.isEmpty ?? text.trim() === "",
    attachmentCount: overrides.attachmentCount ?? 0,
    isRunning: false,
    isSubmitting: overrides.isSubmitting ?? false,
  } as Partial<PluginComposerApi> as PluginComposerApi;
}

function openPicker(
  options: {
    scope?: PluginComposerScope;
    text?: string;
    isSubmitting?: boolean;
    submittingBlockedReason?: string | null;
  } = {},
) {
  const scope: PluginComposerScope = options.scope ?? {
    kind: "thread",
    threadId: "thr_scope",
  };
  const text = options.text ?? "ship the release notes";
  openSendLater(composerView({ scope, text }));
  return renderSlot(
    picker,
    {},
    {
      composer: {
        scope,
        text,
        isSubmitting: options.isSubmitting,
        submittingBlockedReason: options.submittingBlockedReason,
      },
    },
  );
}

async function chooseScheduleOption(
  slot: ReturnType<typeof openPicker>,
  name: string,
): Promise<void> {
  fireEvent.click(slot.getByRole("combobox", { name: "When to send" }));
  fireEvent.click(await slot.findByRole("option", { name }));
}

function dateInputValue(date: Date): string {
  return [
    String(date.getFullYear()).padStart(4, "0"),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

beforeEach(() => {
  resetSendLaterState();
});

afterEach(() => {
  cleanup();
  resetSendLaterState();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("registration", () => {
  it("registers one customization covering both dispatchable composers", () => {
    expect(app.composerCustomizations).toMatchObject([
      {
        id: "send-later",
        // Queued-message editors and side chats are deliberately excluded:
        // neither owns a dispatchable submission of its own.
        scopes: ["thread", "new-thread"],
        plusMenu: [
          { id: "send-later", label: "Send later…", icon: "Calendar" },
        ],
        // The picker is a portalled dialog, so the mount point wears no card
        // chrome.
        banners: [{ id: "send-later", chrome: "bare" }],
      },
    ]);
  });

  it("disables the row when there is no draft to schedule", () => {
    const disabled = plusMenuItem.disabled as (
      composer: PluginComposerApi,
    ) => boolean;
    expect(disabled(composerView({ text: "" }))).toBe(true);
    expect(disabled(composerView({ isSubmitting: true }))).toBe(true);
    expect(disabled(composerView({}))).toBe(false);
  });

  it("toasts on empty drafts and ignores in-flight composers in plusMenu.run", () => {
    const errorToast = vi.spyOn(toast, "error").mockReturnValue("t1");

    plusMenuItem.run({ composer: composerView({ text: "" }) });
    expect(errorToast).toHaveBeenCalledWith("Nothing to schedule", {
      description: "Type a message first, then choose Send later.",
    });

    errorToast.mockClear();
    expect(openSendLater(composerView({ isSubmitting: true }))).toBe(false);
    plusMenuItem.run({ composer: composerView({ isSubmitting: true }) });
    expect(errorToast).not.toHaveBeenCalled();

    const slot = renderSlot(
      picker,
      {},
      { composer: { scope: { kind: "thread", threadId: "thr_scope" } } },
    );
    expect(slot.queryByRole("dialog")).toBeNull();
  });
});

describe("picker visibility", () => {
  it("stays closed until the plus-menu row opens it", () => {
    const slot = renderSlot(
      picker,
      {},
      { composer: { scope: { kind: "thread", threadId: "thr_scope" } } },
    );
    expect(slot.queryByRole("dialog")).toBeNull();
  });

  it("stays closed in a composer other than the one it was opened from", () => {
    // The store is module-level and every composer mounts this slot, so scope
    // identity is what keeps the picker in one place.
    openSendLater(
      composerView({ scope: { kind: "thread", threadId: "thr_a" } }),
    );
    const slot = renderSlot(
      picker,
      {},
      { composer: { scope: { kind: "thread", threadId: "thr_b" } } },
    );
    expect(slot.queryByRole("dialog")).toBeNull();
  });

  it("closes when the draft leaves from under it", async () => {
    const slot = openPicker();
    expect(slot.getByRole("dialog")).toBeTruthy();

    // The user sent the message the ordinary way while the picker was open.
    await slot.behavior.setComposerText("");

    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
  });
});

describe("scheduling", () => {
  it("previews a preset, then submits only after confirmation", async () => {
    const before = Date.now();
    const slot = openPicker();

    expect(
      slot.getByRole("combobox", { name: "When to send" }).textContent,
    ).toContain("In 1 hour");
    expect(slot.getByText(/^Sends /)).toBeTruthy();
    expect(slot.getByText(/^Local time/)).toBeTruthy();
    expect(slot.inspection.composer.submits).toHaveLength(0);

    fireEvent.click(slot.getByRole("button", { name: "Schedule send" }));

    await waitFor(() =>
      expect(slot.inspection.composer.submits).toHaveLength(1),
    );
    const { sendAt } = slot.inspection.composer.submits[0]!;
    expect(sendAt).toBeGreaterThanOrEqual(before + HOUR_MS);
    expect(sendAt).toBeLessThanOrEqual(Date.now() + HOUR_MS);

    // The host's own submit pipeline consumed the draft, so nothing is left to
    // schedule and the picker closes.
    await waitFor(() => expect(slot.inspection.composer.text).toBe(""));
    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
  });

  it("schedules a new-thread draft through the same composer pipeline", async () => {
    // The whole point of routing through the composer: a new-thread draft is
    // scheduled with the execution selections the host resolves, not with
    // anything this plugin could assemble.
    const before = Date.now();
    const slot = openPicker({
      scope: { kind: "new-thread", projectId: "prj_1" },
    });

    expect(
      slot.getByText(/model and environment selected in the composer/),
    ).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Schedule send" }));

    await waitFor(() =>
      expect(slot.inspection.composer.submits).toHaveLength(1),
    );
    expect(slot.inspection.composer.submits[0]!.sendAt).toBeGreaterThanOrEqual(
      before + HOUR_MS,
    );
  });

  it("reveals structured custom fields and schedules their local time", async () => {
    const slot = openPicker();
    const target = new Date(Date.now());
    target.setDate(target.getDate() + 2);
    target.setHours(14, 30, 0, 0);

    await chooseScheduleOption(slot, "Custom date and time");
    fireEvent.change(slot.getByLabelText("Date"), {
      target: { value: dateInputValue(target) },
    });
    fireEvent.change(slot.getByLabelText("Time"), {
      target: { value: "14:30" },
    });
    fireEvent.click(slot.getByRole("button", { name: "Schedule send" }));

    await waitFor(() =>
      expect(slot.inspection.composer.submits).toHaveLength(1),
    );
    expect(slot.inspection.composer.submits[0]!.sendAt).toBe(target.getTime());
  });

  it("blocks a custom time that has already passed", async () => {
    const slot = openPicker();
    const today = new Date();

    await chooseScheduleOption(slot, "Custom date and time");
    fireEvent.change(slot.getByLabelText("Date"), {
      target: { value: dateInputValue(today) },
    });
    fireEvent.change(slot.getByLabelText("Time"), {
      target: { value: "00:00" },
    });

    expect(slot.getByRole("alert").textContent).toContain("future");
    expect(
      slot
        .getByRole("button", { name: "Schedule send" })
        .hasAttribute("disabled"),
    ).toBe(true);
    expect(slot.inspection.composer.submits).toHaveLength(0);
    expect(slot.inspection.composer.text).toBe("ship the release notes");
  });

  it("resolves a relative preset from the confirmation time", async () => {
    const slot = openPicker();
    const now = Date.now();
    const confirmationTime = now + 2 * HOUR_MS;
    vi.spyOn(Date, "now").mockReturnValue(confirmationTime);

    fireEvent.click(slot.getByRole("button", { name: "Schedule send" }));

    await waitFor(() =>
      expect(slot.inspection.composer.submits).toHaveLength(1),
    );
    expect(slot.inspection.composer.submits[0]!.sendAt).toBe(
      confirmationTime + HOUR_MS,
    );
  });

  it("cancels without submitting or clearing the draft", () => {
    const slot = openPicker();

    fireEvent.click(slot.getByRole("button", { name: "Cancel" }));

    expect(slot.queryByRole("dialog")).toBeNull();
    expect(slot.inspection.composer.submits).toHaveLength(0);
    expect(slot.inspection.composer.text).toBe("ship the release notes");
  });

  it("shows inline submit errors, clears on edit, falls back on blank errors, and resets on reopen", async () => {
    const scope: PluginComposerScope = { kind: "thread", threadId: "thr_err" };
    const slot = openPicker({
      scope,
      submittingBlockedReason: "Pick a model first.",
    });

    await chooseScheduleOption(slot, "In 2 hours");
    fireEvent.click(slot.getByRole("button", { name: "Schedule send" }));
    await waitFor(() =>
      expect(slot.getByRole("alert").textContent).toBe("Pick a model first."),
    );
    expect(slot.inspection.composer.text).toBe("ship the release notes");

    fireEvent.click(slot.getByRole("button", { name: "Cancel" }));
    act(() => {
      openSendLater(composerView({ scope }));
    });
    expect(slot.queryByRole("alert")).toBeNull();
    expect(
      slot.getByRole("combobox", { name: "When to send" }).textContent,
    ).toContain("In 1 hour");

    cleanup();
    resetSendLaterState();

    const blankSlot = openPicker({ submittingBlockedReason: "   " });
    fireEvent.click(blankSlot.getByRole("button", { name: "Schedule send" }));
    await waitFor(() =>
      expect(blankSlot.getByRole("alert").textContent).toBe(
        "Could not schedule this message. Try again.",
      ),
    );
  });

  it("handles an expired preset on confirmation and lets the user recover", async () => {
    const beforeEvening = new Date(2026, 7, 25, 17, 59, 50, 0).getTime();
    const afterEvening = new Date(2026, 7, 25, 18, 0, 5, 0).getTime();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(beforeEvening);

    const slot = openPicker();
    await chooseScheduleOption(slot, "This evening");

    nowSpy.mockReturnValue(afterEvening);
    fireEvent.click(slot.getByRole("button", { name: "Schedule send" }));

    expect(slot.getByRole("alert").textContent).toContain("passed");
    expect(slot.queryByText(/^Sends /)).toBeNull();
    expect(
      slot.getByRole("combobox", { name: "When to send" }).textContent,
    ).toContain("Choose a time");
    expect(
      slot
        .getByRole("button", { name: "Schedule send" })
        .hasAttribute("disabled"),
    ).toBe(true);
    expect(slot.inspection.composer.submits).toHaveLength(0);

    await chooseScheduleOption(slot, "Tomorrow morning");
    expect(slot.queryByRole("alert")).toBeNull();
    fireEvent.click(slot.getByRole("button", { name: "Schedule send" }));
    await waitFor(() =>
      expect(slot.inspection.composer.submits).toHaveLength(1),
    );
  });

  it("prevents duplicate submits, respects composer.isSubmitting, and scopes close per composer", async () => {
    const successToast = vi.spyOn(toast, "success").mockReturnValue("t1");
    const slot = openPicker();
    const form = slot.getByRole("dialog").querySelector("form")!;

    fireEvent.submit(form);
    fireEvent.submit(form);

    await waitFor(() =>
      expect(slot.inspection.composer.submits).toHaveLength(1),
    );
    await waitFor(() => expect(successToast).toHaveBeenCalledTimes(1));

    cleanup();
    resetSendLaterState();

    const scopeA: PluginComposerScope = { kind: "thread", threadId: "thr_a" };
    const scopeB: PluginComposerScope = {
      kind: "new-thread",
      projectId: "prj_b",
    };
    const slotA = openPicker({ scope: scopeA });
    const slotB = renderSlot(
      picker,
      {},
      { composer: { scope: scopeB, text: "draft b", isSubmitting: true } },
    );
    act(() => {
      openSendLater(composerView({ scope: scopeB, text: "draft b" }));
    });
    expect(
      slotB
        .getByRole("button", { name: "Schedule send" })
        .hasAttribute("disabled"),
    ).toBe(true);
    await slotA.behavior.setComposerText("");
    expect(slotB.getAllByRole("dialog")).toHaveLength(1);
  });
});

describe("composerScopeKey", () => {
  it("distinguishes every composer kind and edge-case identity", () => {
    const keys = [
      composerScopeKey({ kind: "thread", threadId: "t1" }),
      composerScopeKey({
        kind: "queued-message",
        threadId: "t1",
        queuedMessageId: "q1",
      }),
      composerScopeKey({
        kind: "queued-message",
        threadId: "t2",
        queuedMessageId: "q1",
      }),
      composerScopeKey({
        kind: "side-chat",
        projectId: "p1",
        parentThreadId: "t1",
        tabId: "tab1",
        childThreadId: null,
      }),
      composerScopeKey({ kind: "new-thread", projectId: null }),
      composerScopeKey({ kind: "new-thread", projectId: "" }),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });
});
