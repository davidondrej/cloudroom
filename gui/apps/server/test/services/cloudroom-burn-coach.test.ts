import { describe, expect, it } from "vitest";
import { burnCoachNote } from "../../src/services/cloudroom/delivery-notes.js";
import type { CloudRuntime } from "../../src/services/cloudroom/runtime.js";

type Burn = { credits: number; subagents: number };

function runtime(burns: Record<string, Burn>) {
  const states = new Map<string, { burnToldAt: number; burnToldCredits: number }>();
  const rt = {
    sandboxes: { burnCoach: (thread: string) => burns[thread] ?? null },
    state: (thread: string) => {
      let entry = states.get(thread);
      if (!entry) states.set(thread, (entry = { burnToldAt: 0, burnToldCredits: 0 }));
      return entry;
    },
  } as unknown as CloudRuntime;
  return { rt, states };
}

describe("Burn Guard note for a Local parent", () => {
  it("warns the Local top thread of a burning family, starts the cooldown only once sent, and re-fires on 2x", () => {
    const burns: Record<string, Burn> = { local_top: { credits: 1_600, subagents: 6 } };
    const { rt, states } = runtime(burns);

    expect(burnCoachNote(rt, "unrelated")).toBeNull();
    expect(states.has("unrelated")).toBe(false);

    const first = burnCoachNote(rt, "local_top")!;
    expect(first.note).toContain("~1,600 credits in the last hour across 6 subagents");
    expect(first.note).toContain("Use fewer Cloud workers.");
    expect(first.note).not.toContain("--shared-sandbox");
    expect(first.note).toContain("room-cli usage local_top");
    // A failed send leaves the note due for the next prompt.
    expect(burnCoachNote(rt, "local_top")).not.toBeNull();

    first.sent();
    expect(burnCoachNote(rt, "local_top")).toBeNull();
    burns.local_top = { credits: 3_200, subagents: 8 };
    expect(burnCoachNote(rt, "local_top")?.note).toContain("~3,200 credits");
  });

  it("keeps the sandbox advice for Cloud threads", () => {
    const { rt } = runtime({ sbx: { credits: 1_200, subagents: 0 } });
    const note = burnCoachNote(rt, "cloud_thread", "sbx")!.note;
    expect(note).toContain("use --shared-sandbox for read-only work");
    expect(note).toContain("room-cli usage sbx");
  });
});
