// @vitest-environment jsdom
import { cleanup, fireEvent } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@cloudroom/plugin-sdk/testing/app";

const app = await loadPluginApp(() => import("./app"));

afterEach(cleanup);

function render(volume?: { name: string; credits_per_gb_month: number }, error?: string) {
  const submit = vi.fn(async () => undefined);
  const slot = renderSlot(app.pendingInteractions[0]!, {
    interaction: {
      id: "pint_test",
      threadId: "thr_test",
      title: "Use a GPU?",
      payload: {
        gpu: "1x H100 80 GB",
        name: "H100",
        count: 1,
        cpu: 8,
        memory: 48,
        disk: 100,
        hours: 2,
        purpose: "Fine-tune the classifier.",
        credits_per_hour: 10_261,
        max_credits: 20_522,
        credits_left: 131_400,
        ...(volume && { volume }),
        ...(error && { error }),
      },
      createdAt: 0,
      expiresAt: null,
    },
    submit,
    cancel: async () => undefined,
  });
  return { slot, submit };
}

it("opens with no choice focused", () => {
  render();
  expect(document.activeElement).toBe(document.body);
});

it.each([
  ["Approve · ~21,000 credits", { approve: true }],
  ["Deny", { approve: false }],
])("%s sends its own answer", (name, value) => {
  const { slot, submit } = render();
  fireEvent.click(slot.getByRole("button", { name }));
  expect(submit).toHaveBeenCalledExactlyOnceWith(value);
});

it("shows a failed storage approval and lets the user retry with the displayed price", async () => {
  const volume = { name: "models", credits_per_gb_month: 80 };
  const { slot, submit } = render(volume);
  submit.mockRejectedValueOnce(new Error("Price changed"));
  const approve = slot.getByRole("button", { name: /^Approve/ });
  fireEvent.click(approve);
  expect((await slot.findByRole("alert")).textContent).toContain("Price changed");
  fireEvent.click(approve);
  expect(submit).toHaveBeenLastCalledWith({ approve: true, volume });
  expect(slot.queryByRole("alert")).toBeNull();
});

it("comes back with why the last click didn't go through", () => {
  expect(render(undefined, "The website can't be reached.").slot.getByRole("alert").textContent).toBe("The website can't be reached.");
});

it("denies on Escape", () => {
  const { slot, submit } = render();
  fireEvent.keyDown(slot.getByRole("button", { name: "Deny" }), {
    key: "Escape",
  });
  expect(submit).toHaveBeenCalledExactlyOnceWith({ approve: false });
});

it("renders the sandbox resize approval card and submits Approve/Deny", () => {
  const submit = vi.fn(async () => undefined);
  const slot = renderSlot(app.pendingInteractions[1]!, {
    interaction: {
      id: "pint_resize",
      threadId: "thr_test",
      title: "Resize sandbox to 8 vCPU / 16 GB RAM",
      payload: {
        from_vcpus: 4,
        from_memory_gb: 8,
        target_vcpus: 8,
        target_memory_gb: 16,
        target_memory_mib: 16384,
        extra_ram_credits_per_hour: 600,
        credits_left: 50_000,
        reason: "Next.js build OOMed",
        error: "Turn still finishing; try again.",
      },
      createdAt: 0,
      expiresAt: null,
    },
    submit,
    cancel: async () => undefined,
  });
  expect(slot.getByText("8 vCPU · 16 GB RAM")).toBeTruthy();
  expect(slot.getByText("Up to 4,000/hr busy CPU + 600/hr RAM")).toBeTruthy();
  expect(slot.getByText("Turn still finishing; try again.")).toBeTruthy();
  fireEvent.click(slot.getByRole("button", { name: "Approve" }));
  expect(submit).toHaveBeenCalledExactlyOnceWith({ approve: true });
});
