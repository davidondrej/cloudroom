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
  children: CssNode[];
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

interface CssFrame {
  head: string;
  ignoredBraceDepth: number;
  nodes: CssNode[];
  openBrace: number;
  parens: number;
  parent: CssFrame | null;
  segStart: number;
}

function parseCssNodes(css: string): CssNode[] {
  const root: CssFrame = {
    head: "",
    ignoredBraceDepth: 0,
    nodes: [],
    openBrace: -1,
    parens: 0,
    parent: null,
    segStart: 0,
  };
  let frame = root;
  const appendRest = (end: number) => {
    const rest = css.slice(frame.segStart, end);
    if (rest.trim().length > 0) {
      frame.nodes.push({ head: rest, body: null, children: [] });
    }
  };

  for (let i = 0; i < css.length; i += 1) {
    const ch = css[i];
    if (ch === "\\") {
      i += 1;
    } else if (ch === '"' || ch === "'") {
      i = scanQuoted(css, i);
    } else if (ch === "(") {
      frame.parens += 1;
    } else if (ch === ")") {
      frame.parens -= 1;
    } else if (ch === "{" && frame.parens !== 0) {
      // These braces close the enclosing block scan without creating CSS nodes.
      frame.ignoredBraceDepth += 1;
    } else if (ch === "}" && frame.ignoredBraceDepth > 0) {
      frame.ignoredBraceDepth -= 1;
    } else if (frame.parens === 0 && ch === ";") {
      frame.nodes.push({
        head: css.slice(frame.segStart, i + 1),
        body: null,
        children: [],
      });
      frame.segStart = i + 1;
    } else if (frame.parens === 0 && ch === "{") {
      frame = {
        head: css.slice(frame.segStart, i),
        ignoredBraceDepth: 0,
        nodes: [],
        openBrace: i,
        parens: 0,
        parent: frame,
        segStart: i + 1,
      };
    } else if (ch === "}" && frame.parent !== null) {
      appendRest(i);
      const parent = frame.parent;
      parent.nodes.push({
        head: frame.head,
        body: css.slice(frame.openBrace + 1, i),
        children: frame.nodes,
      });
      frame = parent;
      frame.segStart = i + 1;
    }
  }
  if (frame.parent !== null) {
    throw new Error("Unbalanced braces in compiled plugin CSS.");
  }
  appendRest(css.length);
  return root.nodes;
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

// "split": nested rules that can be emitted once per arm; "join": keep the list.
interface NestedRuleAnalysis {
  hasSibling: boolean;
  mode: "none" | "split" | "join";
}

// Analyze every subtree once, bottom-up, instead of recursively reparsing it.
function analyzeNestedRules(
  roots: CssNode[],
): WeakMap<CssNode, NestedRuleAnalysis> {
  const analyses = new WeakMap<CssNode, NestedRuleAnalysis>();
  const pending: Array<{ node: CssNode; visited: boolean }> = [];
  for (let i = roots.length - 1; i >= 0; i -= 1) {
    pending.push({ node: roots[i]!, visited: false });
  }
  while (pending.length > 0) {
    const { node, visited } = pending.pop()!;
    if (!visited) {
      pending.push({ node, visited: true });
      for (let i = node.children.length - 1; i >= 0; i -= 1) {
        pending.push({ node: node.children[i]!, visited: false });
      }
      continue;
    }

    let hasSibling = false;
    let mode: NestedRuleAnalysis["mode"] = "none";
    for (const child of node.children) {
      if (child.body === null) continue;
      const trimmed = child.head.trim();
      const childAnalysis = analyses.get(child)!;
      if (!trimmed.startsWith("@")) {
        const selectors = splitSelectors(trimmed);
        hasSibling ||=
          selectors.some(selectorHasSibling) || childAnalysis.hasSibling;
        const childMode = selectors.some(selectorCrossesParent)
          ? "join"
          : childAnalysis.mode === "join"
            ? "join"
            : "split";
        if (childMode === "join") {
          mode = "join";
        } else if (mode === "none") {
          mode = "split";
        }
      } else if (RECURSIVE_AT_RULES.has(atRuleName(trimmed))) {
        hasSibling ||= childAnalysis.hasSibling;
        if (childAnalysis.mode === "join") mode = "join";
        else if (childAnalysis.mode === "split" && mode === "none") {
          mode = "split";
        }
      }
    }
    analyses.set(node, { hasSibling, mode });
  }
  return analyses;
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

function ensureNoLeakedClassRule(root: CssNode): void {
  const pending = [root];
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (node.body === null) continue;
    const trimmed = node.head.trim();
    if (!trimmed.startsWith("@")) {
      if (trimmed.includes(".")) {
        throw new Error(
          `Compiled plugin CSS has a class rule outside the utilities layer (${trimmed.slice(0, 80)}). Its utilities would leak into the host page; check the Tailwind version against buildTailwindCss()'s input.`,
        );
      }
      continue;
    }
    if (RECURSIVE_AT_RULES.has(atRuleName(trimmed))) {
      for (let i = node.children.length - 1; i >= 0; i -= 1) {
        pending.push(node.children[i]!);
      }
    }
  }
}

function rewriteScopedBlock(css: string, scopePrefix: string): string {
  const roots = parseCssNodes(css);
  const analyses = analyzeNestedRules(roots);
  const pending: Array<CssNode | string> = [...roots].reverse();
  let output = "";
  while (pending.length > 0) {
    const item = pending.pop()!;
    if (typeof item === "string") {
      output += item;
      continue;
    }
    const node = item;
    if (node.body === null) {
      output += node.head;
      continue;
    }
    const trimmed = node.head.trim();
    if (trimmed.startsWith("@")) {
      output += `${node.head}{`;
      if (RECURSIVE_AT_RULES.has(atRuleName(trimmed))) {
        pending.push("}");
        for (let i = node.children.length - 1; i >= 0; i -= 1) {
          pending.push(node.children[i]!);
        }
      } else {
        output += `${node.body}}`;
      }
      continue;
    }
    const analysis = analyses.get(node)!;
    const scoped = splitSelectors(trimmed).flatMap((sel) =>
      analysis.hasSibling || selectorHasSibling(sel)
        ? [`${scopePrefix} ${sel}`]
        : [`${scopePrefix} ${sel}`, `${scopePrefix}${sel}`],
    );
    // Nesting a list flattens to :is(a,b):hover, which Chromium can't bucket by class.
    output +=
      analysis.mode === "split"
        ? scoped.map((sel) => `${sel}{${node.body}}`).join("")
        : `${scoped.join(",")}{${node.body}}`;
  }
  return output;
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
