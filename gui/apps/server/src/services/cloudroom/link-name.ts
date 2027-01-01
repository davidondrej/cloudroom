import { readFile } from "node:fs/promises";
import { isShareName } from "@cloudroom/domain/share-name";
import type { LinkName } from "@cloudroom/sdk";
import { Type } from "@earendil-works/pi-ai";
import { z } from "zod";
import { CLOUDROOM_PUBLISH_SITE_SCRIPT_PATH } from "../../cloudroom-workspace-asset.js";
import type { CommandResultSideEffectsDeps } from "../../internal/command-result-side-effects.js";
import { INFERENCE_POLICY, inferenceCompleteWithFallback } from "../ai/inference.js";
import { callHostOnlineRpcForWork } from "../hosts/online-rpc.js";
import type { PluginService } from "../plugins/plugin-service.js";
import { readUiPreferences } from "../system/ui-preferences.js";
import { promptSuggestionModels } from "../threads/prompt-suggestion.js";

// Readable links for shared ports, like vertical-ai-canvas.cloudroom.run (docs/scopes/mobile.md#link-names). The Connect
// plugin asks when a port is shared, and keeps the name. The model that guesses the user's next prompt picks it, from the
// page's title and folder alone: a thread's name could put something private in an address.

const LOOK_MS = 30_000;
/** Leaves room for the "-2" a taken name gets. */
const MAX_LENGTH = 35;
const WORDS = 3;
/** Titles a new project starts with, which say nothing about it. */
const STARTER = /^(?:vite|react app|create next app|document|untitled|welcome)\b/iu;

const port = z.number().int().min(1).max(65_535);
const namedSchema = z.object({
  name: z.string().max(100),
  port: port.nullable(),
  app: z.object({ folder: z.string().max(4_096).nullable(), title: z.string().max(1_000) }).strict(),
}).strict();
export const linkNameSchema = z.object({
  hostId: z.string().min(1).max(200),
  port,
  named: z.array(namedSchema).max(1_000),
  pick: z.boolean(),
}).strict();
type Named = z.infer<typeof namedSchema>;

const foundSchema = z.union([
  z.object({ ok: z.literal(true), folder: z.string().nullable(), title: z.string(), place: z.string(), busy: z.array(z.number()) }),
  z.object({ ok: z.literal(false), code: z.string(), message: z.string().optional() }),
]);
const namesSchema = Type.Object({ names: Type.Array(Type.String()) });

const PROMPT = `You name the web address of an app someone is building. It becomes NAME.cloudroom.run.

Return:
- names: 3 different names, best first. If the first is taken, we use the next.

Style:
Say exactly what it is, in the app's own words. Exactly 3 words, never 4: two for the subject, then one for the kind of thing it is (slides, deck, canvas, chat, map, shop, dashboard).
Examples: a meal planner is weekly-meal-planner, unpaid invoices are unpaid-invoices-dashboard, a marathon tracker is marathon-training-tracker

Always:
- Real lowercase words joined by single dashes. Only a-z and 0-9. At most 30 characters.
- Someone who sees only the address knows which of the owner's apps it is.
- Never make up facts about the app.
- Skip dates, ports, version numbers, and random letters.
- A starter's title, like "Vite + React", says nothing. Go by the folder then.
- Never use "cloudroom", "app", "localhost", or a person's name.

The app:`;

/** What a shared port's link may be called, best first, or the name its app already has (`keep`). Without `pick`, the user
 *  named it, so this only tells which app it is. */
export async function linkName(deps: CommandResultSideEffectsDeps, input: z.infer<typeof linkNameSchema>, plugins?: PluginService): Promise<LinkName> {
  const { hostId, named } = input;
  const look = { describe: true, port: input.port, named: named.flatMap((other) => (other.port === null ? [] : [{ port: other.port, folder: other.app.folder }])) };
  const script = `const INPUT = ${JSON.stringify(look)};\n${await readFile(CLOUDROOM_PUBLISH_SITE_SCRIPT_PATH, "utf8")}`;
  const { stdout } = await callHostOnlineRpcForWork(deps, { hostId, timeoutMs: LOOK_MS + 5_000, command: { type: "host.run_script", script, timeoutMs: LOOK_MS } });
  const found = foundSchema.parse(JSON.parse(stdout.trim().split("\n").at(-1) || '{"ok":false,"code":"timeout"}'));
  if (!found.ok && found.code !== "not_running") throw new Error(`Could not look at port ${input.port}: ${found.message ?? found.code}`);
  // No server there yet: the link stays as it is.
  if (!found.ok) return { app: null, keep: named.find((other) => other.port === input.port)?.name ?? null, names: [] };
  const app = { folder: found.folder, title: found.title };
  const keep = input.pick ? knownName(app, input.port, named, found.busy) : null;
  if (!input.pick || keep !== null) return { app, keep, names: [] };
  const names = [...(await modelNames(deps, found.title, found.place, plugins)), ...plainNames(found.title, found.place)];
  return { app, keep, names: [...new Set(names)].filter((name) => isShareName(name) && name.length <= MAX_LENGTH) };
}

/** The name an app already has. Its port alone proves nothing, since every new project starts on the same one. Its folder
 *  alone doesn't either: one folder can serve several apps, and `busy` ports still do. */
export function knownName(app: Named["app"], port: number, named: Named[], busy: number[]): string | null {
  const title = (one: Named["app"]) => (STARTER.test(one.title) ? "" : one.title);
  const sameTitle = (other: Named) => title(app) === title(other.app);
  const sameFolder = (other: Named) => app.folder !== null && app.folder === other.app.folder;
  const here = named.find((other) => {
    if (other.port !== port) return false;
    if (sameFolder(other) || (sameTitle(other) && title(app))) return true;
    // Docker hides the folder. Then only another title tells two apps apart.
    return (app.folder === null || other.app.folder === null) && (!title(app) || !title(other.app));
  });
  const moved = named.filter((other) => sameFolder(other) && sameTitle(other) && !busy.includes(other.port ?? 0));
  return (here ?? moved.at(-1))?.name ?? null;
}

async function modelNames(deps: CommandResultSideEffectsDeps, title: string, place: string, plugins?: PluginService): Promise<string[]> {
  if (!title && !place) return [];
  const models = await promptSuggestionModels(deps, readUiPreferences(deps)["promptSuggestions.model"].value, plugins);
  if (!models) return [];
  const { maxAttempts, retryDelayMs, timeoutMs } = INFERENCE_POLICY.linkName;
  const result = await inferenceCompleteWithFallback(deps, {
    fallbackOnAnyError: true,
    label: "Link name inference",
    maxAttempts,
    primaryModel: models.primary,
    fallbackModel: models.fallback,
    priority: "interactive",
    prompt: `${PROMPT}\n- Page title: ${title || "none"}\n- Folder: ${place || "unknown"}`,
    reasoningEffort: "low",
    retryDelayMs,
    schema: namesSchema,
    timeoutMs,
  }).catch(() => null); // Already logged. The link still gets a plain name.
  const names = (result?.names ?? []).slice(0, 3).map((name) => name.trim().toLowerCase());
  const right = (name: string) => name.split("-").length === WORDS;
  return [...names.filter(right), ...names.filter((name) => !right(name))];
}

/** Without a model: the first words of the title, then the last ones of the folder. */
function plainNames(title: string, place: string): string[] {
  const words = (text: string) => text.normalize("NFKD").toLowerCase().match(/[a-z0-9]+/gu) ?? [];
  return [words(STARTER.test(title) ? "" : title).slice(0, WORDS), words(place.split("/").slice(-2).join(" ")).slice(-WORDS)]
    .map((found) => (found.length === 1 ? [...found, "app"] : found).join("-"));
}
