import { useMemo, useState } from "react";
import { COMPUTER } from "@cloudroom/domain";
import type { PluginPendingInteractionProps } from "@cloudroom/plugin-sdk/app";
import { z } from "zod";
import { Button } from "@cloudroom/shared-ui/button";
import { Checkbox } from "@cloudroom/shared-ui/checkbox";
import { Icon } from "@cloudroom/shared-ui/icon";
import { OsLogo } from "@cloudroom/shared-ui/os-logo";

// Which of the user's computers runs a Cloud agent's Mac command, when two or more could (#232). The app's server
// shows this card in the chat (apps/server/src/services/cloudroom/computer-picks.ts) and sends the answer to Core.
// One click runs. No lime: it's a choice, not an approval (David, 2026-11-28). Inline styles: the app's Tailwind build
// doesn't scan plugins, so only its shared classes are safe here.
export const COMPUTER_PICK_RENDERER_ID = "computer-pick";
export const MAC_ACCESS_RENDERER_ID = "mac-access";

const payloadSchema = z.object({
  agent: z.string(),
  kind: z.string(),
  command: z.string(),
  write: z.boolean(),
  computers: z.array(z.object({ id: z.string(), name: z.string().nullable(), os: z.string().nullable(), here: z.boolean() })),
});
const INDENT = 34; // The title's icon and its gap.
const OS = new Set(["macos", "linux", "windows"]);

function Command({ text }: { text: string }) {
  return (
    <code style={{ borderRadius: 4, background: "color-mix(in oklab, var(--foreground) 6%, transparent)", padding: "2px 6px", fontSize: 12, color: "var(--foreground)" }} className="font-mono">
      {text}
    </code>
  );
}

const macAccessPayloadSchema = z.object({
  agent: z.string(),
  kind: z.string(),
  command: z.string(),
  write: z.boolean(),
});

function ActionText({ agent, kind, command }: { agent: string; kind: string; command: string }) {
  return kind === "push" ? (
    <>{agent} wants to copy <Command text={command} />.</>
  ) : kind === "computer_use" ? (
    <>{agent} wants to control apps on this {COMPUTER}.</>
  ) : (
    <>{agent} wants to run <Command text={command} />.</>
  );
}

export function MacAccessCard({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const parsed = useMemo(() => macAccessPayloadSchema.safeParse(interaction.payload), [interaction.payload]);
  const [busy, setBusy] = useState(false);
  if (!parsed.success)
    return (
      <Button variant="outline" onClick={() => void cancel().catch(() => undefined)}>
        Dismiss invalid request
      </Button>
    );
  const { agent, kind, command } = parsed.data;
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
    <div style={{ padding: "0 10px" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <Icon name="Laptop" aria-hidden style={{ width: 22, height: 22, flexShrink: 0, color: "var(--foreground)" }} />
        <p style={{ fontSize: 20, fontWeight: 600, letterSpacing: "-0.01em", lineHeight: 1.25, color: "var(--foreground)" }}>
          Allow {agent} to access this {COMPUTER}?
        </p>
      </div>
      <p style={{ marginLeft: INDENT, marginTop: 6, fontSize: 14, lineHeight: 1.6, color: "var(--muted-foreground)" }}>
        This Cloud loop starts without {COMPUTER} access. <ActionText agent={agent} kind={kind} command={command} /> Allowing gives this thread {COMPUTER} access using your current {COMPUTER} access setting.
      </p>
      <div style={{ marginLeft: INDENT, marginTop: 12, display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <Button
          type="button"
          size="sm"
          disabled={busy}
          onClick={() => void answer(true)}
          style={{ background: "var(--foreground)", color: "var(--background)" }}
        >
          Allow for this thread
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void answer(false)} style={{ color: "var(--muted-foreground)" }}>
          Deny
        </Button>
      </div>
    </div>
  );
}

export function ComputerPickCard({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const parsed = useMemo(() => payloadSchema.safeParse(interaction.payload), [interaction.payload]);
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState(false);
  if (!parsed.success)
    return (
      <Button variant="outline" onClick={() => void cancel().catch(() => undefined)}>
        Dismiss invalid request
      </Button>
    );
  const { agent, kind, command, write, computers } = parsed.data;
  const pick = async (computer: string | null) => {
    setBusy(true);
    try {
      await submit({ computer, remember: computer !== null && remember });
    } catch {
    } finally {
      setBusy(false);
    }
  };
  const sorted = [...computers].sort((a, b) => Number(b.here) - Number(a.here));
  return (
    <div style={{ padding: "0 10px" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <Icon name="Laptop" aria-hidden style={{ width: 22, height: 22, flexShrink: 0, color: "var(--foreground)" }} />
        <p style={{ fontSize: 20, fontWeight: 600, letterSpacing: "-0.01em", lineHeight: 1.25, color: "var(--foreground)" }}>
          Which computer should {agent} use?
        </p>
      </div>
      <p style={{ marginLeft: INDENT, marginTop: 6, fontSize: 14, lineHeight: 1.6, color: "var(--muted-foreground)" }}>
        {kind === "push" ? (
          <>{agent} needs your computer to copy <Command text={command} />.</>
        ) : kind === "computer_use" ? (
          <>{agent} needs your computer to control its apps.</>
        ) : (
          <>{agent} needs your computer to run <Command text={command} />.{write ? "" : " It’s read-only."}</>
        )}
      </p>
      <div style={{ marginLeft: INDENT, marginTop: 12, display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        {sorted.map((c) => (
          <Button
            key={c.id}
            type="button"
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => void pick(c.id)}
            style={{ gap: 6, ...(c.here ? { background: "var(--foreground)", color: "var(--background)" } : {}) }}
          >
            {c.os && OS.has(c.os) ? <OsLogo os={c.os as "macos" | "linux" | "windows"} /> : <Icon name="Laptop" aria-hidden />}
            {c.name ?? "Unnamed computer"}
            {c.here ? <span style={{ fontWeight: 400, opacity: 0.6 }}>you’re here</span> : null}
          </Button>
        ))}
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void pick(null)} style={{ color: "var(--muted-foreground)" }}>
          Don’t run
        </Button>
      </div>
      <label style={{ marginLeft: INDENT, marginTop: 10, display: "flex", width: "fit-content", alignItems: "center", gap: 8, fontSize: 13, color: "var(--muted-foreground)" }}>
        <Checkbox
          checked={remember}
          onCheckedChange={(checked) => setRemember(checked === true)}
          style={remember ? { background: "var(--foreground)", borderColor: "var(--foreground)", color: "var(--background)" } : undefined}
        />
        Remember for this thread
      </label>
    </div>
  );
}
