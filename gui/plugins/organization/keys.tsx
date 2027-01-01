import { useEffect, useState, type ClipboardEvent, type FormEvent } from "react";
import { experimental_Icon as Icon, useRpc, useSdk } from "@cloudroom/plugin-sdk/app";
import { Checkbox } from "@cloudroom/shared-ui/checkbox";
import { useConfirm } from "@cloudroom/shared-ui/confirm-dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@cloudroom/shared-ui/popover";
import { z } from "zod";
import { teamKeysSchema, type orgRpcContract, type TeamKeys } from "./contract.js";
import { ago, button, errorText, primary, Section } from "./settings.js";

type Key = TeamKeys["keys"][number];
type Change = Parameters<ReturnType<typeof useSdk>["cloudroom"]["teamKey"]>[0];
const nameOf = (email: string) => email.split("@")[0] ?? email;
const box = "min-w-0 rounded-md border border-border bg-transparent px-3 py-1.5 font-mono text-xs outline-none focus:border-foreground/30";

// Pasting a `NAME=key` line fills both boxes, only for a name in capitals: many secrets have a `=` of their own. A key
// with a well-known start names itself. A key file (PEM or JSON) is kept here, as a text box drops its line breaks.
const KNOWN: [RegExp, string][] = [[/^sk-or-/, "OPENROUTER_API_KEY"], [/^sk-ant-/, "ANTHROPIC_API_KEY"], [/^sk-proj-/, "OPENAI_API_KEY"], [/^gsk_/, "GROQ_API_KEY"], [/^re_/, "RESEND_API_KEY"], [/^(ghp_|github_pat_)/, "GITHUB_TOKEN"]];
function parse(text: string) {
  const line = text.trim().match(/^(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=\s*(["']?)(?!=)(\S+)\2$/);
  if (line) return { name: line[1]!, value: line[3]! };
  const name = KNOWN.find(([start]) => start.test(text.trim()))?.[1];
  return name || text.trim().includes("\n") ? { name: name ?? "", value: text.trim() } : null;
}

/** API keys teammates share (docs/scopes/organizations.md#api-keys): pick who gets each one, and copy it with one click. */
export function KeysTab() {
  const rpc = useRpc<typeof orgRpcContract>(), { cloudroom } = useSdk();
  const [view, setView] = useState<TeamKeys | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState("");
  const { ask, popup } = useConfirm();
  useEffect(() => { void rpc.call("keys", {}).then(setView, (failure) => setError(errorText(failure))); }, [rpc]);
  const run = async <T,>(work: () => Promise<T>) => {
    setBusy(true); setError(null);
    try { return await work(); } catch (failure) { setError(errorText(failure)); return null; } finally { setBusy(false); }
  };
  const change = (input: Change) => run(async () => { setView(teamKeysSchema.parse(await cloudroom.teamKey(input))); return true; });
  // The key goes straight to the clipboard. Nothing here keeps or shows it.
  const copy = (id: string) => run(async () => {
    const key = cloudroom.teamKey({ op: "copy", id }).then((reply) => new Blob([z.object({ value: z.string() }).parse(reply).value], { type: "text/plain" }));
    await Promise.all([key, navigator.clipboard.write([new ClipboardItem({ "text/plain": key })])]);
    return true;
  });
  const remove = async (key: Key) => {
    if (await ask({ title: `Remove ${key.name}?`, description: "Nobody can copy it here anymore. Whoever already copied it still has it.", confirmLabel: "Remove" })) void change({ op: "remove", id: key.id });
  };
  const shown = error && <p role="alert" className="text-xs text-destructive">{error}</p>;
  if (!view) return shown || <p className="text-xs text-muted-foreground">Loading…</p>;
  const query = search.trim().toLowerCase(), keys = view.keys.filter((key) => key.name.toLowerCase().includes(query));
  return (
    <div className="space-y-3">
      <Section title="API keys" count={view.keys.length} action={view.keys.length > 5 && (
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <Icon name="Search" className="size-3.5" />
          <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search keys" aria-label="Search keys" autoComplete="off" spellCheck={false} className="w-40 bg-transparent text-foreground outline-none placeholder:text-muted-foreground" />
        </label>
      )}>
        <AddKey people={view.people.filter((email) => email !== view.me)} busy={busy} add={(key) => change({ op: "save", ...key })} />
        <ul className="divide-y divide-border">
          {keys.map((key) => <Row key={key.id} item={key} view={view} busy={busy} copy={() => copy(key.id)} share={(add, drop) => change({ op: "share", id: key.id, add, drop })} remove={() => void remove(key)} />)}
          {!keys.length && <li className="px-4 py-3 text-xs text-muted-foreground">{query ? "No key matches." : "No keys yet. Paste one above and pick who gets it."}</li>}
        </ul>
      </Section>
      <p className="text-xs text-muted-foreground">Keys are encrypted. Only the people you pick can copy them, with a click here. When someone leaves your team, replace the keys they copied.</p>
      {shown}
      {popup}
    </div>
  );
}

function AddKey({ people, busy, add }: { people: string[]; busy: boolean; add: (key: { name: string; value: string; to: string[] }) => Promise<unknown> }) {
  const [name, setName] = useState(""), [value, setValue] = useState(""), [to, setTo] = useState<string[]>([]);
  const paste = (event: ClipboardEvent<HTMLInputElement>) => {
    const key = parse(event.clipboardData.getData("text"));
    if (!key) return;
    event.preventDefault(); setName((typed) => typed.trim() ? typed : key.name); setValue(key.value);
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (await add({ name: name.trim(), value, to })) { setName(""); setValue(""); setTo([]); }
  };
  return (
    <form className="grid gap-2 border-b border-border p-3 md:grid-cols-[1fr_1fr_auto_auto]" onSubmit={(event) => void submit(event)}>
      <input value={name} onChange={(event) => setName(event.target.value)} onPaste={paste} placeholder="OPENAI_API_KEY" maxLength={64} autoComplete="off" spellCheck={false} aria-label="Key name" className={box} />
      <input type="password" value={value} onChange={(event) => setValue(event.target.value)} onPaste={paste} placeholder="Paste the key" autoComplete="off" spellCheck={false} aria-label="Key" className={box} />
      <People people={people} value={to} change={setTo} empty="Who gets it?" />
      <button className={`${primary} justify-center`} disabled={busy || !name.trim() || !value.trim() || !to.length}><Icon name="Lock" className="size-3.5" />Share</button>
    </form>
  );
}

function Row({ item, view, busy, copy, share, remove }: { item: Key; view: TeamKeys; busy: boolean; copy: () => Promise<unknown>; share: (add: string[], drop: string[]) => Promise<unknown>; remove: () => void }) {
  const [copied, setCopied] = useState(false), gone = item.copied.filter((copy) => copy.gone);
  // A new pick saves once, when the list closes.
  const [draft, setDraft] = useState<string[] | null>(null), to = draft ?? item.to;
  const save = async () => {
    const add = to.filter((email) => !item.to.includes(email)), drop = item.to.filter((email) => !to.includes(email));
    if (add.length || drop.length) await share(add, drop);
    setDraft(null);
  };
  const onCopy = async () => { if (await copy()) { setCopied(true); setTimeout(() => setCopied(false), 2000); } };
  return (
    <li className="px-4 py-2.5">
      <div className="flex flex-wrap items-center gap-3">
        <code title={item.name} className="min-w-32 flex-1 truncate text-xs text-foreground">{item.name}</code>
        <span title={item.by ?? undefined} className="text-xs text-muted-foreground">{item.by === view.me ? "You" : item.by ? nameOf(item.by) : "Left the team"} · {ago(Date.parse(item.at))}</span>
        {item.hint && <span className="font-mono text-xs text-muted-foreground">••••{item.hint}</span>}
        {item.manage && <People people={view.people.filter((email) => email !== item.by)} value={to} change={setDraft} closed={() => void save()} copied={item.copied} empty="Only you" busy={busy} />}
        <button type="button" className={`${button} w-[84px] justify-center`} disabled={busy} aria-label={`Copy ${item.name}`} onClick={() => void onCopy()}>
          <Icon name={copied ? "Check" : "Copy"} className="size-3.5" />{copied ? "Copied" : "Copy"}
        </button>
        {item.manage
          ? <button type="button" className="text-muted-foreground enabled:hover:text-destructive" disabled={busy} aria-label={`Remove ${item.name}`} onClick={remove}><Icon name="Trash2" className="size-3.5" /></button>
          : <span className="size-3.5" />}
      </div>
      {gone.length > 0 && <p className="mt-1.5 text-xs text-warning-text">{gone.map((copy) => copy.email).join(", ")} copied this and no longer has access. Make a new key, then share it under the same name.</p>}
    </li>
  );
}

/** Who gets a key. New teammates start without it (ADR 20261228-175900). */
function People({ people, value, change, closed, copied = [], empty, busy = false }: { people: string[]; value: string[]; change: (to: string[]) => void; closed?: () => void; copied?: Key["copied"]; empty: string; busy?: boolean }) {
  const all = people.length > 0 && people.every((email) => value.includes(email));
  const summary = !value.length ? empty : all ? "Everyone" : value.length === 1 ? nameOf(value[0]!) : `${value.length} people`;
  const row = (label: string, checked: boolean, toggle: () => void, note?: string) => (
    <label key={label} className="flex h-8 cursor-pointer items-center gap-2.5 rounded-md px-2 text-xs text-foreground hover:bg-state-hover">
      <Checkbox checked={checked} onCheckedChange={toggle} aria-label={label} />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {note && <span className="shrink-0 text-muted-foreground">{note}</span>}
    </label>
  );
  return (
    <Popover onOpenChange={(open) => { if (!open) closed?.(); }}>
      <PopoverTrigger asChild>
        <button type="button" className={`${button} min-w-[116px] justify-between`} disabled={busy} aria-label={`Who gets it: ${value.length ? summary : closed ? empty : "nobody yet"}`}>
          <span className={`max-w-32 truncate ${value.length ? "text-foreground" : "text-muted-foreground"}`}>{summary}</span>
          <Icon name="ChevronDown" className="size-3.5 opacity-40" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 p-1.5">
        {people.length > 1 && <>{row("Everyone", all, () => change(all ? [] : people))}<div className="mx-2 my-1 h-px bg-border" /></>}
        <div className="max-h-56 overflow-y-auto">
          {people.map((email) => {
            const copy = copied.find((each) => each.email === email);
            return row(email, value.includes(email), () => change(value.includes(email) ? value.filter((each) => each !== email) : [...value, email]), copy && `copied ${ago(Date.parse(copy.at))}`);
          })}
        </div>
        <p className="px-2 py-1.5 text-xs text-muted-foreground">{people.length ? "New teammates don't get it until you pick them." : "Invite a teammate first, under Settings."}</p>
      </PopoverContent>
    </Popover>
  );
}
