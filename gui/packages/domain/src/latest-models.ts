/** Which version of a model is the newest, and when a saved one moves up to it (docs/scopes/cloudroom-agent.md#newest-versions).
 *  The website reads this file too, so it imports nothing. Core has a copy of `followModel` in Rust
 *  (core/src/runtime/mod.rs): both must pass test/follow-model.json. */

/** Model families that changed their name, newest name first. */
const RENAMED = [["gemini-helium", "gemini-*-hydrogen"]];
const VERSION = /\d+(?:[.-]\d{1,2}(?!\d))?/;
const vendor = (id: string) => id.slice(0, id.lastIndexOf("/") + 1);
/** Without the vendor, a Claude ID's date, and the 1M tag. */
const bare = (id: string) => id.slice(vendor(id).length).replace(/(?:-\d{8})?(?:\[1m\])?$/, "");
const family = (id: string) => bare(id).replace(VERSION, "*");
const version = (id: string) => VERSION.exec(bare(id))?.[0].replace("-", ".") ?? "";
const compare = (a: string, b: string) => version(a).localeCompare(version(b), "en", { numeric: true });

/** Every version of a model on a list, newest first; of twins, the first listed. Any spelling of any version finds its family:
 *  `claude-opus-5-5[1m]` finds `anthropic/claude-opus-5.6`, and so do `opus` and `claude-opus-*`. Others, like `-fast`, are
 *  families of their own. */
export function versionsOf<T extends { id: string }>(id: string, list: readonly T[]): T[] {
  const name = family(id);
  return [`gpt-*-${name}`, `gemini-*-${name}`, `claude-${name}-*`, name]
    .flatMap((name) => RENAMED.find((entry) => entry.includes(name)) ?? [name])
    .flatMap((name) => list.filter((model) => family(model.id) === name).sort((a, b) => compare(b.id, a.id)));
}

/** The newest model of a family ("astra", "opus", "neon") on a harness's own list. */
export const newestModel = (models: readonly string[], family: string): string | null =>
  versionsOf(family, models.map((id) => ({ id })))[0]?.id ?? null;

/** A list plus the versions it lacks, each above the first older one of its family. One without an older one stays out. */
export function withVersions<T extends { id: string }>(list: readonly T[], added: readonly T[]): T[] {
  const all = [...list];
  for (const model of added) {
    const versions = versionsOf(model.id, [...all, model]);
    const at = versions.indexOf(model);
    // Listed first or last, it lands in the same place only when no twin has its version.
    const isMissing = versionsOf(model.id, [model, ...all])[at] === model;
    if (isMissing && versions[at + 1]) all.splice(all.indexOf(versions[at + 1]!), 0, model);
  }
  return all;
}

/** Every Fable, every Mythos, and every Claude since 5.5 has 1M context, with or without `[1m]` in its name. */
export const hasMillionContext = (id: string): boolean =>
  id.endsWith("[1m]") || /^claude-(?:fable|mythos)-/.test(bare(id)) || (bare(id).startsWith("claude-") && compare(id, "5.5") >= 0);

/** The Cloudroom harness's default model, and where Never Stop bridges to. */
export const NEVER_STOP_DEFAULT_MODEL = "cloudroom/deepseek-v4.1-flash-1214";
/** "Auto" until 2026-12-27. Saved chats, loops, and defaults still hold its ID. */
export const RETIRED_AUTO_MODEL = "cloudroom/cloudroom-agent";
export const currentModel = (model: string): string =>
  model === RETIRED_AUTO_MODEL ? NEVER_STOP_DEFAULT_MODEL : model;

/** Our own models never get pricier with a new version. Another routed ID, like `openrouter/…`, can, so it stays. */
const FOLLOWED = /^(?:cloudroom\/.+|(?:gpt|gemini)-[\d.]+-[a-z]+|claude-[a-z]+-[\d.-]+(?:\[1m\])?)$/;

/** The model a pick runs as (ADR 20261214-222358). A family name ("astra") is the newest of it the harness lists. A
 *  followed version (a new thread's, or a loop's unless pinned) moves only up, and never out of 1M context: catalogs
 *  leave out models that still run, so a missing one is never a reason to go down. Any other pick stays as it is. */
export function followModel(model: string, listed: readonly string[], follow = false): string {
  const pick = currentModel(model);
  const isFamily = /^[a-z]+(?:\[1m\])?$/.test(pick);
  if (!isFamily && !(follow && FOLLOWED.test(pick))) return pick;
  const fits = listed.filter((id) => vendor(id) === vendor(pick) && (!pick.endsWith("[1m]") || hasMillionContext(id)));
  return newestModel(isFamily ? fits : [pick, ...fits], pick) ?? pick;
}
