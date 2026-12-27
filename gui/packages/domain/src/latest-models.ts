/** Model families that changed their name, newest name first. */
const RENAMED = [["gemini-helium", "gemini-*-hydrogen"]];
const VERSION = /\d+(?:[.-]\d{1,2}(?!\d))?/;
const bare = (id: string) => id.slice(id.lastIndexOf("/") + 1);
const family = (id: string) => bare(id).replace(VERSION, "*");

/** Every version of a model on a list, newest first (docs/scopes/cloudroom-agent.md#newest-versions). Any spelling of any version finds
 *  its family: `claude-opus-5-5` finds `anthropic/claude-opus-5.6`. Twins like `-fast` are families of their own. */
export function versionsOf<T extends { id: string }>(id: string, list: readonly T[]): T[] {
  const names = RENAMED.find((entry) => entry.includes(family(id))) ?? [family(id)];
  const version = (model: T) => VERSION.exec(bare(model.id))?.[0].replace("-", ".") ?? "";
  return names.flatMap((name) =>
    list
      .filter((model) => family(model.id) === name)
      .sort((a, b) => version(b).localeCompare(version(a), "en", { numeric: true })),
  );
}
