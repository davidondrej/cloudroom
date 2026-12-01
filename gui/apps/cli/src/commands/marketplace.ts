import { resolve } from "node:path";
import { Command } from "commander";
import type { PluginMarketplace } from "@cloudroom/server-contract";
import { action } from "../action.js";
import { createCliRoomSdk } from "../client.js";
import { renderBorderlessTable } from "../table.js";
import { outputJson, type JsonOutputOptions } from "./helpers.js";

function canonicalizeSource(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("path:")) {
    return `path:${resolve(trimmed.slice(5))}`;
  }
  return trimmed;
}

function isoOrNever(ts: number | null): string {
  if (ts === null) return "never";
  const d = new Date(ts);
  return Number.isFinite(d.getTime()) ? d.toISOString() : String(ts);
}

function renderMarketplaceDetails(mp: PluginMarketplace): void {
  console.log(`${mp.name}  ${mp.displayName}`);
  console.log(`  source: ${mp.source}`);
  if (mp.resolvedCommit !== null) console.log(`  commit: ${mp.resolvedCommit}`);
  console.log(`  entries: ${mp.entryCount}`);
  console.log(`  refreshed: ${isoOrNever(mp.lastRefreshAt)}`);
  if (mp.lastError !== null) console.log(`  last error: ${mp.lastError}`);
}

export function registerMarketplaceCommands(
  program: Command,
  getUrl: () => string,
): void {
  const mp = program
    .command("marketplace")
    .description("Manage the plugin marketplaces cloudroom reads catalogs from");

  mp.command("add <source>")
    .description(
      "Add a marketplace from an https manifest URL, git:<url>[@<ref>], or path:<directory> (validates and caches the catalog; installs nothing)",
    )
    .option("--json", "Output JSON")
    .action(
      action(async (source: string, opts: JsonOutputOptions) => {
        const added = await createCliRoomSdk(
          getUrl(),
        ).plugins.marketplaces.add({ source: canonicalizeSource(source) });
        if (outputJson(opts, added)) return;
        console.log(`Added marketplace ${added.name}:`);
        renderMarketplaceDetails(added);
        console.log(
          `Adding a marketplace installs nothing. Install an entry with \`room-cli plugin install <id>@${added.name}\`.`,
        );
      }),
    );

  mp.command("list")
    .description("List the marketplaces cloudroom reads catalogs from")
    .option("--json", "Output JSON")
    .action(
      action(async (opts: JsonOutputOptions) => {
        const rows = await createCliRoomSdk(
          getUrl(),
        ).plugins.marketplaces.list();
        if (outputJson(opts, rows)) return;
        console.log(
          renderBorderlessTable(
            {
              head: ["Name", "Source", "Entries", "Refreshed"],
              colWidths: [24, 58, 9, 26],
              trimTrailingWhitespace: true,
            },
            rows.map((m) => [
              m.official ? `${m.name} (official)` : m.name,
              m.source,
              String(m.entryCount),
              m.lastError === null
                ? isoOrNever(m.lastRefreshAt)
                : `failed: ${m.lastError}`,
            ]),
          ),
        );
      }),
    );

  mp.command("refresh [name]")
    .description(
      "Re-read one marketplace catalog, or every one of them. Discovery metadata and icons only: a refresh never installs, updates, or runs plugin code",
    )
    .option("--json", "Output JSON")
    .action(
      action(async (name: string | undefined, opts: JsonOutputOptions) => {
        const outcomes = await createCliRoomSdk(
          getUrl(),
        ).plugins.marketplaces.refresh(name !== undefined ? { name } : {});
        if (outputJson(opts, outcomes)) return;
        for (const item of outcomes) {
          console.log(
            item.ok
              ? `${item.name}: ${item.marketplace.entryCount} entries`
              : `${item.name}: refresh failed (${item.error ?? "unknown error"}); keeping the last catalog`,
          );
        }
        if (outcomes.some((o) => !o.ok)) process.exit(1);
      }),
    );

  mp.command("remove <name>")
    .description(
      "Forget a marketplace. room-official and bb-community cannot be removed. Installed plugins keep their direct sources",
    )
    .option("--json", "Output JSON")
    .action(
      action(async (name: string, opts: JsonOutputOptions) => {
        const removed = await createCliRoomSdk(
          getUrl(),
        ).plugins.marketplaces.remove({ name });
        if (outputJson(opts, removed)) return;
        console.log(`Removed marketplace ${name}.`);
        if (removed.convertedPluginIds.length > 0) {
          console.log(
            `Kept as direct installs: ${removed.convertedPluginIds.join(", ")}`,
          );
        }
      }),
    );
}
