import { useState } from "react";
import { experimental_Diff as Diff, experimental_SourceCode as SourceCode, useSdk } from "@cloudroom/plugin-sdk/app";
import { Button } from "@cloudroom/shared-ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@cloudroom/shared-ui/dialog";
import { useCorner } from "@cloudroom/shared-ui/lib/corner";
import type { TeamScript } from "./contract.js";
import { errorText } from "./settings.js";

/** One hunk over the whole file, so every line of the new script shows. */
export function patchOf(before: string, after: string) {
  const old = before.split("\n"), next = after.split("\n"), most = Math.min(old.length, next.length);
  let head = 0, tail = 0;
  while (head < most && old[head] === next[head]) head++;
  while (tail < most - head && old[old.length - 1 - tail] === next[next.length - 1 - tail]) tail++;
  const lines = (mark: string, text: string[]) => text.map((line) => mark + line);
  return [`@@ -1,${old.length} +1,${next.length} @@`, ...lines(" ", old.slice(0, head)), ...lines("-", old.slice(head, old.length - tail)),
    ...lines("+", next.slice(head, next.length - tail)), ...lines(" ", next.slice(next.length - tail)), ""].join("\n");
}

/** A team's new or changed setup script waits for this member's yes (ADR 20261226-235100): a corner card, then the
 *  script. Trust needs their own click (human-click.ts), so no agent can say yes. The website's /org has the same. */
export function ScriptReview({ script, onAnswer }: { script: TeamScript; onAnswer: () => void }) {
  const { cloudroom } = useSdk();
  const corner = useCorner("invite", script.id); // An invite goes to people without a team, so the two never meet.
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null);
  const title = script.approved ? "Your team's setup script changed" : "Review your team's setup script";
  const answer = async (approve: boolean) => {
    setBusy(true); setProblem(null);
    try { await cloudroom.answerTeamScript({ id: script.id, approve }); corner?.answer(approve ? "opened" : "closed"); onAnswer(); }
    catch (failure) { setProblem(errorText(failure)); setBusy(false); }
  };
  return (
    <>
      {corner && !open && (
        <div style={corner.style} className={`${corner.className} w-80 space-y-3 rounded-xl border border-border bg-surface-raised-solid p-4 shadow-lg`}>
          <p className="text-sm">{title}. It runs in your Cloud threads once you trust it.</p>
          <Button size="sm" className="ml-auto flex" onClick={() => setOpen(true)}>Review</Button>
        </div>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="md:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>
              <span className="wrap-anywhere">{script.by ?? "An admin"}</span> saved this script. It would run in your Cloud threads in team repos, with your logins and any access to your computer.{" "}
              {script.approved ? "Until you trust it, the version you approved keeps running." : "Skip it and your threads start without it."}
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-[50dvh] overflow-auto rounded-lg border border-border">
            {script.approved ? <Diff patch={patchOf(script.approved, script.text)} path="setup.sh" overflow="wrap" /> : <SourceCode content={script.text} path="setup.sh" overflow="wrap" />}
          </div>
          {problem && <p role="alert" className="text-xs text-destructive">{problem}</p>}
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => void answer(false)}>Skip</Button>
            <Button disabled={busy} onClick={() => void answer(true)}>Trust script</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
