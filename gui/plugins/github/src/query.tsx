import type { ReactNode } from "react";
import type { CachedItem } from "./contract.js";

export type PanelRoute =
  | { view: "issues" }
  | { view: "pulls" }
  | { view: "new" }
  | { view: "issue"; repo: string; number: number }
  | { view: "pull"; repo: string; number: number };

export function parseRoute(subPath: string): PanelRoute {
  const segs = subPath.split("/").filter(Boolean);
  if (segs[0] === "pulls" && segs.length === 4 && Number.isFinite(Number(segs[3]))) {
    return { view: "pull", repo: `${segs[1]}/${segs[2]}`, number: Number(segs[3]) };
  }
  if (segs[0] === "issues" && segs.length === 4 && Number.isFinite(Number(segs[3]))) {
    return { view: "issue", repo: `${segs[1]}/${segs[2]}`, number: Number(segs[3]) };
  }
  if (segs[0] === "pulls") return { view: "pulls" };
  if (segs[0] === "new") return { view: "new" };
  return { view: "issues" };
}

export function formatRoute(route: PanelRoute): string {
  if (route.view === "issue") return `issues/${route.repo}/${route.number}`;
  if (route.view === "pull") return `pulls/${route.repo}/${route.number}`;
  return route.view;
}

export interface FilterSpec {
  states: string[];
  assignees: string[];
  authors: string[];
  labels: string[];
  repos: string[];
  noAssignee: boolean;
  noLabel: boolean;
  terms: string[];
}

const STATE_MAP: Record<string, string> = { open: "OPEN", closed: "CLOSED", merged: "MERGED" };

export function parseFilterQuery(raw: string): FilterSpec {
  const spec: FilterSpec = {
    states: [],
    assignees: [],
    authors: [],
    labels: [],
    repos: [],
    noAssignee: false,
    noLabel: false,
    terms: [],
  };
  for (const tok of raw.match(/(?:[^\s"]+|"[^"]*")+/g) ?? []) {
    const sep = tok.indexOf(":");
    const key = sep > 0 ? tok.slice(0, sep).toLowerCase() : "";
    const val = sep > 0 ? tok.slice(sep + 1).replace(/"/g, "") : "";
    if (sep > 0 && !val) continue;
    const low = val.toLowerCase();
    if (key === "is" || key === "state") {
      if (STATE_MAP[low]) spec.states.push(STATE_MAP[low]!);
    } else if (key === "assignee") spec.assignees.push(low);
    else if (key === "author") spec.authors.push(low);
    else if (key === "label") spec.labels.push(low);
    else if (key === "repo") spec.repos.push(low);
    else if (key === "no") {
      if (low === "assignee") spec.noAssignee = true;
      if (low === "label") spec.noLabel = true;
    } else {
      spec.terms.push(tok.replace(/"/g, "").toLowerCase());
    }
  }
  return spec;
}

export function matchesFilter(item: CachedItem, spec: FilterSpec, viewer: string | null): boolean {
  const resolveMe = (list: string[]) => list.map((u) => (u === "@me" ? (viewer?.toLowerCase() ?? "\0") : u));
  if (spec.states.length > 0 && !spec.states.includes(item.state.toUpperCase())) return false;
  if (spec.assignees.length > 0) {
    const wanted = resolveMe(spec.assignees);
    if (!item.assignees.some((a) => wanted.includes(a.toLowerCase()))) return false;
  }
  if (spec.authors.length > 0 && !resolveMe(spec.authors).includes(item.author.toLowerCase())) return false;
  if (spec.labels.length > 0) {
    const itemLabels = item.labels.map((l) => l.toLowerCase());
    if (!spec.labels.some((l) => itemLabels.includes(l))) return false;
  }
  if (spec.repos.length > 0 && !spec.repos.includes(item.repo.toLowerCase())) return false;
  if (spec.noAssignee && item.assignees.length > 0) return false;
  if (spec.noLabel && item.labels.length > 0) return false;
  if (spec.terms.length > 0) {
    const text = `${item.title} #${item.number} ${item.repo}`.toLowerCase();
    if (!spec.terms.every((t) => text.includes(t))) return false;
  }
  return true;
}

export interface QueryHint {
  insert: string;
  label: string;
  note?: string;
}

const QUALIFIERS: readonly { key: string; note: string }[] = [
  { key: "is:", note: "open, closed, merged" },
  { key: "assignee:", note: "user or @me" },
  { key: "author:", note: "opened by" },
  { key: "label:", note: "has label" },
  { key: "repo:", note: "owner/repo" },
  { key: "no:", note: "assignee, label" },
];

export function suggestQualifiers(
  token: string,
  vocab: { users: string[]; labels: string[]; repos: string[] },
  kind: "issue" | "pr",
  viewer: string | null,
): QueryHint[] {
  const sep = token.indexOf(":");
  if (sep <= 0) {
    const prefix = token.toLowerCase();
    return QUALIFIERS.filter((q) => q.key.startsWith(prefix)).map((q) => ({ insert: q.key, label: q.key, note: q.note }));
  }
  const key = token.slice(0, sep).toLowerCase();
  const part = token.slice(sep + 1).replace(/"/g, "").toLowerCase();
  const has = (v: string) => v.toLowerCase().includes(part);
  const quote = (v: string) => (/\s/.test(v) ? `"${v}"` : v);

  if (key === "is" || key === "state") {
    return (kind === "pr" ? ["open", "closed", "merged"] : ["open", "closed"])
      .filter(has)
      .map((s) => ({ insert: `${key}:${s} `, label: s }));
  }
  if (key === "assignee" || key === "author") {
    return ["@me", ...vocab.users].filter(has).map((u) => ({
      insert: `${key}:${u} `,
      label: u === "@me" && viewer ? `@me (${viewer})` : u,
    }));
  }
  if (key === "label") return vocab.labels.filter(has).map((l) => ({ insert: `label:${quote(l)} `, label: l }));
  if (key === "repo") return vocab.repos.filter(has).map((r) => ({ insert: `repo:${r} `, label: r }));
  if (key === "no") return ["assignee", "label"].filter(has).map((f) => ({ insert: `no:${f} `, label: `no:${f}` }));
  return [];
}

const TRUSTED_ROLES = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

export function isUntrustedAuthor(item: { author: string; authorAssociation: string }, viewer: string | null): boolean {
  if (item.author.startsWith("app/")) return true;
  return !TRUSTED_ROLES.has(item.authorAssociation) && item.author !== viewer;
}

export function renderInlineText(text: string): ReactNode[] {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^)]+\))/g);
  return parts.map((chunk, i) => {
    if (chunk.startsWith("`") && chunk.endsWith("`")) {
      return <code key={i} className="rounded bg-surface-recessed px-1 py-0.5 font-mono text-[11px]">{chunk.slice(1, -1)}</code>;
    }
    if (chunk.startsWith("**") && chunk.endsWith("**")) {
      return <strong key={i} className="font-semibold">{chunk.slice(2, -2)}</strong>;
    }
    const link = /^\[([^\]]+)\]\((https?:\/\/[^)]+)\)$/.exec(chunk);
    if (link) {
      return (
        <a key={i} href={link[2]} target="_blank" rel="noreferrer" className="text-file-accent underline underline-offset-2">
          {link[1]}
        </a>
      );
    }
    return chunk;
  });
}

export function SafeMarkdown({ text }: { text: string }) {
  if (!text.trim()) return <p className="text-xs italic text-muted-foreground">No description provided.</p>;
  const blocks = text.split(/```[\w-]*\n([\s\S]*?)```/g);
  return (
    <div className="space-y-2 text-xs leading-relaxed text-foreground">
      {blocks.map((block, idx) =>
        idx % 2 === 1 ? (
          <pre key={idx} className="overflow-x-auto rounded-md border border-border-hairline bg-surface-recessed p-2.5 font-mono text-[11px]">
            <code>{block.trimEnd()}</code>
          </pre>
        ) : (
          <div key={idx} className="space-y-1.5">
            {block
              .split(/\n{2,}/)
              .map((p) => p.trim())
              .filter(Boolean)
              .map((para, pIdx) => {
                if (para.startsWith("#")) {
                  return <h4 key={pIdx} className="font-semibold text-foreground">{renderInlineText(para.replace(/^#+\s*/, ""))}</h4>;
                }
                return <p key={pIdx} className="whitespace-pre-wrap">{renderInlineText(para)}</p>;
              })}
          </div>
        ),
      )}
    </div>
  );
}
