// Wake events (docs/scopes/wake-events.md): each fires once and continues its own thread. Pure, so the chat and the
// phone (gui/apps/app/src) read them the same way.

/** One still waiting, as its thread's chat shows it. `at` is null when no set time wakes it: CI, or a computer. */
export interface WaitingWake {
  id: string;
  /** Its project when it is Local; null for a Cloud one. */
  projectId: string | null;
  at: number | null;
  text: string;
}

export interface CloudWakeRow {
  id: string;
  kind?: "wake" | "loop";
  name: string;
  prompt: string;
  enabled: boolean;
  fired?: boolean;
  thread_id: string;
  session_id?: string | null;
  session_thread_id?: string | null;
  run_at?: string | null;
}

/** Whether the name in a prompt's header is a wake event's: an agent's own, a CI wait, or what waits for a plan limit
 *  or a computer. */
export const isWakeName = (name: string): boolean =>
  /^(?:Wake: |Wait: CI |Resume after .+ plan limit · |Resume when .+ is back · )/.test(name);

/** What a wake event is for. `room-cli wake` names it after its prompt's first characters, cut mid-sentence: this is
 *  that whole sentence. Cloudroom's own end in the computer and session they are for. */
export function wakeText(name: string, prompt: string): string {
  const start = name.replace(/^Wa(?:ke|it): /, "").replace(/( · [0-9a-f]{12})? · cr_\w+$/, "");
  const at = prompt.indexOf(start.replace(/…$/, ""));
  return (at < 0 ? start : prompt.slice(at)).split(/[.!?](?=\s|$)|\n/, 1)[0]!;
}

/** The thread it wakes. A shared-sandbox child's is filed under the sandbox's thread, and only its session tells. */
const wokenThread = (row: CloudWakeRow) =>
  row.session_thread_id ?? (row.session_id?.startsWith("cr_child_") ? null : row.thread_id);

/** A Cloud thread's wake events still waiting. */
export const cloudWakes = (rows: readonly CloudWakeRow[], threadId: string): WaitingWake[] =>
  rows
    .filter((row) => row.kind === "wake" && row.enabled && !row.fired && wokenThread(row) === threadId)
    .map(({ id, name, prompt, run_at }) => ({
      id,
      projectId: null,
      at: /^(?:Wait: CI |Resume when )/.test(name) ? null : Date.parse(run_at ?? ""),
      text: wakeText(name, prompt),
    }));
