import { useMemo, useState } from "react";
import { COMPUTER, type JsonValue } from "@cloudroom/domain";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon, type BuiltinIconName } from "@cloudroom/shared-ui/icon";
import { z } from "zod";

export const ACCESS_UNLOCK_PLUGIN_ID = "connect";
export const ACCESS_UNLOCK_RENDERER_ID = "access-unlock";

const payloadSchema = z.object({
  agent: z.string(),
  action: z.string(),
  detail: z.string().nullable().optional(),
  kind: z.string().optional(),
});

const UNLOCKED: readonly (readonly [BuiltinIconName, string])[] = [
  ["MessageSquare", "Other threads"],
  ["Laptop", `Your ${COMPUTER}`],
  ["Globe", "Deploys"],
  ["Lock", "All API keys"],
];

function AttemptText({ agent, action, detail, kind }: z.infer<typeof payloadSchema>) {
  const code = (text: string) => (
    <code className="rounded bg-foreground/6 px-1.5 py-0.5 font-mono text-xs wrap-anywhere text-foreground">
      {text}
    </code>
  );
  if (kind === "push" && detail) return <>{agent} wants to copy {code(detail)}.</>;
  if (kind === "computer_use") return <>{agent} wants to control apps on this {COMPUTER}.</>;
  if (kind && detail) return <>{agent} wants to run {code(detail)}.</>;
  return detail
    ? <>{agent} wants to {action} ({code(detail)}).</>
    : <>{agent} wants to {action}.</>;
}

/** Inline card for upgrading one interactive restricted Cloud loop thread to full Cloud thread access.
 *  Lives in apps/app so Desktop, Mac-online PWA, and cold Mac-off PWA render it identically without edge plugins. */
export function AccessUnlockCard({
  payload,
  submit,
  cancel,
}: {
  payload: JsonValue;
  submit: (value: JsonValue) => Promise<void>;
  cancel: () => Promise<void>;
}) {
  const parsed = useMemo(() => payloadSchema.safeParse(payload), [payload]);
  const [busy, setBusy] = useState(false);
  if (!parsed.success) {
    return (
      <Button variant="outline" onClick={() => void cancel().catch(() => undefined)}>
        Dismiss invalid request
      </Button>
    );
  }
  const answer = async (allowed: boolean) => {
    setBusy(true);
    try {
      await submit({ allowed });
    } catch {
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="px-2.5">
      <div className="flex items-center gap-3">
        <Icon name="SquareUnlock02" aria-hidden className="size-[22px] shrink-0 text-foreground" />
        <p className="text-xl font-semibold tracking-[-0.01em] leading-snug text-foreground">
          Unlock full access for this thread?
        </p>
      </div>
      <p className="ml-[34px] mt-1.5 text-sm leading-relaxed text-muted-foreground">
        <AttemptText {...parsed.data} /> This unlocks:
      </p>
      <ul className="ml-[34px] mt-2 flex flex-wrap items-center gap-1.5">
        {UNLOCKED.map(([icon, label]) => (
          <li key={label} className="inline-flex items-center gap-1.5 rounded-full bg-foreground/6 px-2.5 py-1 text-xs text-foreground">
            <Icon name={icon} aria-hidden className="size-3.5 text-muted-foreground" />
            {label}
          </li>
        ))}
      </ul>
      <div className="ml-[34px] mt-3 flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          disabled={busy}
          onClick={() => void answer(true)}
          className="bg-foreground text-background hover:bg-foreground/90"
        >
          Unlock for this thread
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => void answer(false)}
          className="text-muted-foreground"
        >
          Deny
        </Button>
      </div>
    </div>
  );
}
