import {
  templateDefinitions,
  type TemplateId,
  type TemplateVariables,
} from "./generated/templates.generated.js";

const bodies = new Map<TemplateId, string>(
  templateDefinitions.map((d) => [d.id, d.body]),
);

const INNER_IF =
  /^[ \t]*\{\{#if (\w+)\}\}[ \t]*\r?\n((?:(?!\{\{#if )[\s\S])*?)^[ \t]*\{\{\/if\}\}[ \t]*(?:\r?\n|$)/gmu;
const PLACEHOLDER = /\{\{(\w+)\}\}/gu;
const BAD_SYNTAX = /\\\{\{|\{\{(?!\w+\}\})|\{\{else\}\}/u;

function evalConditionals(
  text: string,
  truthy: (key: string) => boolean,
): string {
  let out = text;
  while (true) {
    const next = out.replace(INNER_IF, (_, key: string, inner: string) =>
      truthy(key) ? inner : "",
    );
    if (next === out) return out;
    out = next;
  }
}

export function renderTemplate<Id extends TemplateId>(
  templateId: Id,
  variables: TemplateVariables[Id],
): string {
  const raw = bodies.get(templateId)!;
  if (BAD_SYNTAX.test(evalConditionals(raw, () => true))) {
    throw new Error(`Template "${templateId}" uses unsupported syntax`);
  }
  const map = variables as Record<string, string | undefined>;
  return evalConditionals(raw, (key) => Boolean(map[key]))
    .replace(PLACEHOLDER, (_, key: string) => map[key] ?? "")
    .trim();
}
