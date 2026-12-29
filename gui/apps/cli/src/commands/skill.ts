import { readFile } from "node:fs/promises";
import { Command } from "commander";
import { PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import type { SkillsRegistryArea } from "@cloudroom/sdk";
import type { RegistryRanking, RegistrySkill, TeamSkill } from "@cloudroom/server-contract";
import { action } from "../action.js";
import { createCliRoomSdk } from "../client.js";
import type { ContextSnapshot } from "../context-env.js";
import { renderBorderlessTable } from "../table.js";
import {
  collectOption,
  confirmDestructiveAction,
  outputJson,
  type JsonOutputOptions,
} from "./helpers.js";
import { resolveMachineId, selectMachines } from "./machine.js";

const ENRICH_PARALLELISM = 6;
const ENRICH_ROW_CAP = 48;

interface WorkspaceFlags extends JsonOutputOptions {
  environment?: string;
  project?: string;
}

function attachWorkspaceFlags(cmd: Command): Command {
  return cmd
    .option(
      "--project <id>",
      "Project ID (defaults to ROOM_PROJECT_ID or personal)",
    )
    .option("--environment <id>", "Project environment workspace")
    .option("--json", "Print machine-readable JSON output");
}

function resolveWorkspaceTarget(
  opts: WorkspaceFlags,
  ctx: ContextSnapshot,
): { environmentId: string | null; projectId: string } {
  return {
    projectId: opts.project ?? ctx.projectId ?? PERSONAL_PROJECT_ID,
    environmentId: opts.environment ?? null,
  };
}

function parseNonNegInt(raw: string | undefined, defaultValue: number): number {
  if (raw === undefined) return defaultValue;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`Expected a nonnegative integer, received "${raw}".`);
  }
  return n;
}

async function runBoundedPool<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const output: R[] = new Array(items.length);
  let cursor = 0;
  const slots = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: slots }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        output[idx] = await worker(items[idx]!);
      }
    }),
  );
  return output;
}

async function fillMissingStars(
  registry: SkillsRegistryArea,
  items: readonly RegistrySkill[],
): Promise<RegistrySkill[]> {
  const uniqueSources = new Map<string, string>();
  for (const s of items) {
    if (s.stars !== null) continue;
    const key = s.source.toLowerCase();
    if (!uniqueSources.has(key)) uniqueSources.set(key, s.source);
    if (uniqueSources.size >= ENRICH_ROW_CAP) break;
  }
  const pairs = [...uniqueSources.entries()];
  const fetched = await runBoundedPool(
    pairs,
    ENRICH_PARALLELISM,
    async ([key, source]) => {
      const stars = await registry
        .repositoryStars({ source })
        .then((r) => r.stars)
        .catch(() => null);
      return [key, stars] as const;
    },
  );
  const starMap = new Map(fetched);
  return items.map((s) => {
    if (s.stars !== null) return s;
    const count = starMap.get(s.source.toLowerCase());
    return count !== undefined && count !== null ? { ...s, stars: count } : s;
  });
}

async function fillSummariesAndInstalls(
  registry: SkillsRegistryArea,
  items: readonly RegistrySkill[],
  ranking: RegistryRanking,
): Promise<(RegistrySkill & { lifetimeInstalls: number | null })[]> {
  const isTrending = ranking === "trending";
  const toFetch = items
    .filter((s) => s.summary === null || isTrending)
    .slice(0, ENRICH_ROW_CAP);
  const details = new Map(
    await runBoundedPool(toFetch, ENRICH_PARALLELISM, async (s) => {
      const entry = await registry
        .get({ registrySkillId: s.id })
        .catch(() => null);
      return [s.id, entry] as const;
    }),
  );
  return items.map((s) => {
    const detail = details.get(s.id) ?? null;
    return {
      ...s,
      summary: detail?.summary ?? s.summary,
      lifetimeInstalls: isTrending ? (detail?.installs ?? null) : s.installs,
    };
  });
}

const TEAM_SKILL_STATUS: Record<TeamSkill["status"], string> = {
  mine: "yours",
  new: "not added",
  update: "update waiting",
  added: "added",
  own: "you have your own",
};

export function registerSkillCommands(
  program: Command,
  getUrl: () => string,
  getContext: () => ContextSnapshot,
): void {
  const skill = program
    .command("skill")
    .description("List, inspect, edit, install, share, and remove skills");

  attachWorkspaceFlags(skill.command("list"))
    .description("List installed and discovered skills")
    .action(
      action(async (opts: WorkspaceFlags) => {
        const res = await createCliRoomSdk(getUrl()).skills.list(
          resolveWorkspaceTarget(opts, getContext()),
        );
        if (outputJson(opts, res)) return;
        console.log(
          renderBorderlessTable(
            {
              head: ["ID", "NAME", "SCOPE", "PROVIDER", "EDITABLE", "PATH"],
              colWidths: [72, 24, 18, 14, 10, 48],
              trimTrailingWhitespace: true,
            },
            res.skills.map((s) => [
              s.id,
              s.name,
              s.scope,
              s.provider ?? "cloudroom",
              s.manageable ? "yes" : "no",
              s.filePath,
            ]),
          ),
        );
      }),
    );

  attachWorkspaceFlags(skill.command("show <skill-id>"))
    .description("Print an installed skill file")
    .option("--path <path>", "Skill-relative file path", "SKILL.md")
    .action(
      action(async (skillId: string, opts: WorkspaceFlags & { path: string }) => {
        const res = await createCliRoomSdk(getUrl()).skills.getContent({
          ...resolveWorkspaceTarget(opts, getContext()),
          skillId,
          path: opts.path,
        });
        if (outputJson(opts, res)) return;
        console.error(`Revision: ${res.revision}`);
        process.stdout.write(res.content);
      }),
    );

  attachWorkspaceFlags(skill.command("files <skill-id>"))
    .description("List files included in an installed skill")
    .action(
      action(async (skillId: string, opts: WorkspaceFlags) => {
        const res = await createCliRoomSdk(getUrl()).skills.listFiles({
          ...resolveWorkspaceTarget(opts, getContext()),
          skillId,
        });
        if (outputJson(opts, res)) return;
        for (const f of res.files) console.log(f);
        if (res.truncated) console.error("File list truncated.");
      }),
    );

  attachWorkspaceFlags(skill.command("update <skill-id>"))
    .description("Replace an editable skill's SKILL.md from a local file")
    .requiredOption("--file <path>", "Local SKILL.md to upload")
    .requiredOption(
      "--revision <sha256>",
      "Revision returned by room-cli skill show --json",
    )
    .action(
      action(
        async (
          skillId: string,
          opts: WorkspaceFlags & { file: string; revision: string },
        ) => {
          const content = await readFile(opts.file, "utf8");
          const res = await createCliRoomSdk(getUrl()).skills.update({
            ...resolveWorkspaceTarget(opts, getContext()),
            skillId,
            content,
            revision: opts.revision,
          });
          if (outputJson(opts, res)) return;
          console.log(`Updated ${res.filePath}`);
        },
      ),
    );

  attachWorkspaceFlags(skill.command("delete <skill-id>"))
    .description("Delete an editable user-owned skill")
    .option("--yes", "Skip the confirmation prompt")
    .action(
      action(
        async (skillId: string, opts: WorkspaceFlags & { yes?: boolean }) => {
          if (
            !opts.yes &&
            !(await confirmDestructiveAction(
              `Delete ${skillId}? This cannot be undone.`,
            ))
          ) {
            console.log("Aborted.");
            return;
          }
          const res = await createCliRoomSdk(getUrl()).skills.remove({
            ...resolveWorkspaceTarget(opts, getContext()),
            skillId,
          });
          if (outputJson(opts, res)) return;
          console.log(`Deleted ${res.deletedPath}`);
        },
      ),
    );

  skill
    .command("share <name>")
    .description("Share one of your skills with your team")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (name: string, opts: JsonOutputOptions) => {
        const res = await createCliRoomSdk(getUrl()).skills.team.share(
          name.startsWith("skill_") ? { skillId: name } : { name },
        );
        if (outputJson(opts, res)) return;
        console.log(
          `Shared ${name} with your team. Teammates add it in the app, under Skills > From your team. Your edits reach them too.`,
        );
      }),
    );

  skill
    .command("unshare <name>")
    .description("Stop sharing a skill with your team")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (name: string, opts: JsonOutputOptions) => {
        const res = await createCliRoomSdk(getUrl()).skills.team.stop({ name });
        if (outputJson(opts, res)) return;
        console.log(
          `Stopped sharing ${name}. Teammates who added it keep their copy.`,
        );
      }),
    );

  skill
    .command("team")
    .description("List the skills your team shares")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: JsonOutputOptions) => {
        const res = await createCliRoomSdk(getUrl()).skills.team.list();
        if (outputJson(opts, res)) return;
        if (!res.inTeam) return console.log("You are not in a team yet.");
        if (res.skills.length === 0) return console.log("Your team shares no skills yet.");
        console.log(
          renderBorderlessTable(
            {
              head: ["NAME", "FROM", "HERE", "DESCRIPTION"],
              colWidths: [28, 32, 18, 60],
              trimTrailingWhitespace: true,
            },
            res.skills.map((s) => [
              s.name,
              s.mine ? "you" : s.email,
              TEAM_SKILL_STATUS[s.status],
              s.description,
            ]),
          ),
        );
        for (const s of res.skills) {
          if (s.problem) console.error(`Your last edit to ${s.name} was not shared. ${s.problem}`);
        }
      }),
    );

  skill
    .command("search [query]")
    .description(
      "Search the skills.sh registry, or list what is trending with no query",
    )
    .option("--page <number>", "Zero-based result page", "0")
    .option(
      "--per-page <number>",
      `Results per page; above ${ENRICH_ROW_CAP} leaves lifetime install counts unresolved`,
      "24",
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          query: string | undefined,
          opts: JsonOutputOptions & { page?: string; perPage?: string },
        ) => {
          const registry = createCliRoomSdk(getUrl()).skills.registry;
          const raw = await registry.search({
            query,
            page: parseNonNegInt(opts.page, 0),
            perPage: parseNonNegInt(opts.perPage, 24),
          });
          const withStars = await fillMissingStars(registry, raw.skills);
          const enriched = await fillSummariesAndInstalls(
            registry,
            withStars,
            raw.ranking,
          );
          const payload = { ...raw, skills: enriched };

          const missingCount = enriched.filter(
            (s) => s.lifetimeInstalls === null,
          ).length;
          if (missingCount > 0) {
            console.error(
              `Lifetime install counts unresolved for ${missingCount} of ${enriched.length} skills — a detail page could not be fetched, or the page exceeds the ${ENRICH_ROW_CAP}-row enrichment cap. Those rows carry lifetimeInstalls: null and print as "—"; installs still counts the ranking's window.`,
            );
          }

          if (outputJson(opts, payload)) return;
          console.log(
            renderBorderlessTable(
              {
                head: ["ID", "INSTALLS", "STARS", "SUMMARY"],
                colWidths: [48, 12, 10, 48],
                trimTrailingWhitespace: true,
              },
              enriched.map((s) => [
                s.id,
                s.lifetimeInstalls === null ? "—" : String(s.lifetimeInstalls),
                s.stars === null ? "—" : String(s.stars),
                s.summary ?? "",
              ]),
            ),
          );
        },
      ),
    );

  skill
    .command("registry")
    .description("Inspect skills.sh registry entries")
    .command("detail <registry-skill-id>")
    .description("Show registry metadata and the bounded file preview")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (registrySkillId: string, opts: JsonOutputOptions) => {
        const registry = createCliRoomSdk(getUrl()).skills.registry;
        const entry = await registry.get({ registrySkillId });
        const [detail, [enriched]] = await Promise.all([
          registry.detail({ source: entry.source, skillId: entry.skillId }),
          fillMissingStars(registry, [entry]),
        ]);
        const item = enriched ?? entry;
        if (outputJson(opts, { skill: item, detail })) return;
        console.log(`Name: ${item.name}`);
        console.log(`ID: ${item.id}`);
        console.log(`Source: ${item.source}`);
        console.log(`Installs: ${item.installs}`);
        console.log(`Stars: ${item.stars ?? "—"}`);
        console.log(`URL: ${item.url}`);
        if (item.summary) console.log(`Summary: ${item.summary}`);
        console.log(`Revision: ${detail.hash ?? "unknown"}`);
        if (detail.files === null) {
          console.log("Files: unavailable");
          return;
        }
        for (const f of detail.files) {
          console.log(`\n--- ${f.path} ---`);
          process.stdout.write(f.contents);
          if (!f.contents.endsWith("\n")) process.stdout.write("\n");
        }
      }),
    );

  skill
    .command("install <registry-skill-id>")
    .description(
      "Install a canonical skills.sh entry into cloudroom user skills",
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (registrySkillId: string, opts: JsonOutputOptions) => {
        const res = await createCliRoomSdk(getUrl()).skills.registry.install({
          registrySkillId,
        });
        if (outputJson(opts, res)) return;
        console.log(`Installed ${res.filePath}`);
      }),
    );

  skill
    .command("cli-skills-status")
    .description(
      "Show whether each machine has Cloudroom's built-in CLI skills installed",
    )
    .option(
      "--machine <id-or-name>",
      "Machine to report on (repeatable, defaults to every persistent machine)",
      collectOption,
      [],
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: JsonOutputOptions & { machine: string[] }) => {
        const sdk = createCliRoomSdk(getUrl());
        const hostIds =
          opts.machine.length > 0
            ? (() => sdk.hosts.list())().then((hosts) =>
                opts.machine.map((m) => resolveMachineId(hosts, m)),
              )
            : Promise.resolve(undefined);
        const ids = await hostIds;
        const res = await sdk.system.cliSkillsStatus(
          ids !== undefined ? { hostIds: ids } : {},
        );
        if (outputJson(opts, res)) return;
        console.log(
          renderBorderlessTable(
            {
              head: ["MACHINE", "STATUS"],
              colWidths: [32, 16],
              trimTrailingWhitespace: true,
            },
            res.machines.map((m) => [m.hostName, m.status]),
          ),
        );
      }),
    );

  skill
    .command("install-cli-skills")
    .description(
      "Install Cloudroom's built-in CLI skills into ~/.agents/skills and ~/.claude/skills on a machine",
    )
    .option(
      "--machine <id-or-name>",
      "Machine to install onto (repeatable, defaults to every connected persistent machine)",
      collectOption,
      [],
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: JsonOutputOptions & { machine: string[] }) => {
        const sdk = createCliRoomSdk(getUrl());
        const hosts = await sdk.hosts.list();
        const hostIds =
          opts.machine.length > 0
            ? opts.machine.map((m) => resolveMachineId(hosts, m))
            : selectMachines(hosts, "persistent")
                .filter((h) => h.status === "connected")
                .map((h) => h.id);
        if (hostIds.length === 0) {
          throw new Error("No connected machine to install the skills onto.");
        }
        const res = await sdk.system.installCliSkills({ hostIds });
        if (outputJson(opts, res)) return;
        for (const item of res.results) {
          if (!item.ok) {
            console.error(`${item.hostName}: ${item.errorMessage}`);
            continue;
          }
          for (const inst of item.installations) {
            console.log(
              `${item.hostName}: installed ${inst.name} to ${inst.path}`,
            );
          }
        }
        if (res.results.some((r) => !r.ok)) {
          throw new Error("The install failed on at least one machine.");
        }
      }),
    );
}
