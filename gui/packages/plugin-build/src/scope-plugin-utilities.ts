const RECURSIVE_AT_RULES = new Set([
  "media",
  "supports",
  "container",
  "layer",
  "scope",
  "starting-style",
]);

interface CssNode {
  head: string;
  body: string | null;
}

export function pluginScopeRoots(pluginId: string): string {
  return `[data-room-plugin="${pluginId}"]`;
}

function scanQuoted(css: string, start: number): number {
  const q = css[start];
  for (let i = start + 1; i < css.length; i += 1) {
    if (css[i] === "\\") i += 1;
    else if (css[i] === q) return i;
  }
  throw new Error("Unterminated string in compiled plugin CSS.");
}

function scanBlockEnd(css: string, openBrace: number): number {
  let depth = 0;
  for (let i = openBrace; i < css.length; i += 1) {
    const ch = css[i];
    if (ch === "\\") i += 1;
    else if (ch === '"' || ch === "'") i = scanQuoted(css, i);
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  throw new Error("Unbalanced braces in compiled plugin CSS.");
}

function parseCssNodes(css: string): CssNode[] {
  const nodes: CssNode[] = [];
  let segStart = 0;
  let parens = 0;

  for (let i = 0; i < css.length; i += 1) {
    const ch = css[i];
    if (ch === "\\") {
      i += 1;
    } else if (ch === '"' || ch === "'") {
      i = scanQuoted(css, i);
    } else if (ch === "(") {
      parens += 1;
    } else if (ch === ")") {
      parens -= 1;
    } else if (parens === 0 && ch === ";") {
      nodes.push({ head: css.slice(segStart, i + 1), body: null });
      segStart = i + 1;
    } else if (parens === 0 && ch === "{") {
      const close = scanBlockEnd(css, i);
      nodes.push({
        head: css.slice(segStart, i),
        body: css.slice(i + 1, close),
      });
      i = close;
      segStart = i + 1;
    }
  }

  const rest = css.slice(segStart);
  if (rest.trim().length > 0) nodes.push({ head: rest, body: null });
  return nodes;
}

function splitSelectors(raw: string): string[] {
  const list: string[] = [];
  let start = 0;
  let parens = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "\\") i += 1;
    else if (ch === '"' || ch === "'") i = scanQuoted(raw, i);
    else if (ch === "(") parens += 1;
    else if (ch === ")") parens -= 1;
    else if (ch === "," && parens === 0) {
      list.push(raw.slice(start, i));
      start = i + 1;
    }
  }
  list.push(raw.slice(start));
  return list.map((s) => s.trim()).filter(Boolean);
}

const atRuleName = (head: string) =>
  /^@([\w-]+)/.exec(head)?.[1]?.toLowerCase() ?? "";

function selectorHasSibling(sel: string): boolean {
  let depth = 0;
  let hit = false;
  for (let i = 0; i < sel.length; i += 1) {
    const ch = sel[i];
    if (ch === "\\") i += 1;
    else if (ch === '"' || ch === "'") i = scanQuoted(sel, i);
    else if (ch === "(" || ch === "[") depth += 1;
    else if (ch === ")" || ch === "]") depth -= 1;
    else if (depth === 0 && ch === "&") hit = false;
    else if (depth === 0 && (ch === "+" || ch === "~")) hit = true;
  }
  return hit;
}

function bodyHasNestedSibling(body: string): boolean {
  return parseCssNodes(body).some((node) => {
    if (node.body === null) return false;
    const trimmed = node.head.trim();
    if (trimmed.startsWith("@")) {
      return (
        RECURSIVE_AT_RULES.has(atRuleName(trimmed)) &&
        bodyHasNestedSibling(node.body)
      );
    }
    return (
      splitSelectors(trimmed).some(selectorHasSibling) ||
      bodyHasNestedSibling(node.body)
    );
  });
}

// Splitting is only safe when & appears once, outside any function but :where().
// `&>&`, `:not(&)`, `:has(>&)`, `.a:is(&)` or `:nth-child(2 of &)` would match differently.
function selectorCrossesParent(sel: string): boolean {
  const open: boolean[] = [];
  let refs = 0;
  for (let i = 0; i < sel.length; i += 1) {
    const ch = sel[i];
    if (ch === "\\") i += 1;
    else if (ch === '"' || ch === "'") i = scanQuoted(sel, i);
    else if (ch === "(" || ch === "[")
      open.push(ch === "(" && !/:where$/i.test(sel.slice(0, i)));
    else if (ch === ")" || ch === "]") open.pop();
    else if (ch === "&") {
      refs += 1;
      if (refs > 1 || open.includes(true)) return true;
    }
  }
  return false;
}

// "split": nested rules that can be emitted once per arm; "join": keep the list.
function nestedRuleMode(body: string): "none" | "split" | "join" {
  let mode: "none" | "split" | "join" = "none";
  for (const node of parseCssNodes(body)) {
    if (node.body === null) continue;
    const trimmed = node.head.trim();
    let child: "none" | "split" | "join";
    if (!trimmed.startsWith("@")) {
      child =
        splitSelectors(trimmed).some(selectorCrossesParent) ||
        nestedRuleMode(node.body) === "join"
          ? "join"
          : "split";
    } else if (RECURSIVE_AT_RULES.has(atRuleName(trimmed))) {
      child = nestedRuleMode(node.body);
    } else {
      child = "none";
    }
    if (child === "join") return "join";
    if (child === "split") mode = "split";
  }
  return mode;
}

function ensureNoLeakedClassRule(node: CssNode): void {
  if (node.body === null) return;
  const trimmed = node.head.trim();
  if (!trimmed.startsWith("@")) {
    if (!trimmed.includes(".")) return;
    throw new Error(
      `Compiled plugin CSS has a class rule outside the utilities layer (${trimmed.slice(0, 80)}). Its utilities would leak into the host page; check the Tailwind version against buildTailwindCss()'s input.`,
    );
  }
  if (!RECURSIVE_AT_RULES.has(atRuleName(trimmed))) return;
  for (const child of parseCssNodes(node.body)) ensureNoLeakedClassRule(child);
}

function rewriteScopedBlock(css: string, scopePrefix: string): string {
  return parseCssNodes(css)
    .map((node) => {
      if (node.body === null) return node.head;
      const trimmed = node.head.trim();
      if (trimmed.startsWith("@")) {
        const inner = RECURSIVE_AT_RULES.has(atRuleName(trimmed))
          ? rewriteScopedBlock(node.body, scopePrefix)
          : node.body;
        return `${node.head}{${inner}}`;
      }
      const nestedSib = bodyHasNestedSibling(node.body);
      const scoped = splitSelectors(trimmed).flatMap((sel) =>
        nestedSib || selectorHasSibling(sel)
          ? [`${scopePrefix} ${sel}`]
          : [`${scopePrefix} ${sel}`, `${scopePrefix}${sel}`],
      );
      // Nesting a list flattens to :is(a,b):hover, which Chromium can't bucket by class.
      return nestedRuleMode(node.body) === "split"
        ? scoped.map((sel) => `${sel}{${node.body}}`).join("")
        : `${scoped.join(",")}{${node.body}}`;
    })
    .join("");
}

export function scopePluginUtilities(css: string, scopeRoots: string): string {
  const scopePrefix = `:where(${scopeRoots})`;
  return parseCssNodes(css)
    .map((node) => {
      if (node.body === null) return node.head;
      if (/^@layer\s+utilities$/.test(node.head.trim())) {
        return `${node.head}{${rewriteScopedBlock(node.body, scopePrefix)}}`;
      }
      ensureNoLeakedClassRule(node);
      return `${node.head}{${node.body}}`;
    })
    .join("");
}
