import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Command } from "commander";
import type { SetupApplySummary } from "@cloudroom/sdk";
import { action } from "../action.js";
import { createCliRoomSdk } from "../client.js";
import { outputJson, type JsonOutputOptions } from "./helpers.js";

const MAX_FETCH_BYTES = 600 * 1024;

async function readBoundedText(res: Response): Promise<string> {
  if (Number(res.headers.get("content-length") ?? 0) > MAX_FETCH_BYTES) {
    await res.body?.cancel().catch(() => {});
    throw new Error("Setup bundle is too large (limit 512 KB).");
  }
  const reader = res.body?.getReader();
  if (!reader) return res.text();
  const chunks: Uint8Array[] = [];
  for (let size = 0; ;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks, size).toString("utf8");
    if ((size += value.length) > MAX_FETCH_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error("Setup bundle is too large (limit 512 KB).");
    }
    chunks.push(value);
  }
}

async function loadSetupInput(target: string): Promise<{ bundle: Record<string, unknown>; author?: string | null; source: string }> {
  let rawText: string;
  let source = target;
  if (/^https?:\/\//u.test(target)) {
    const res = await fetch(target, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) {
      const msg = (await res.json().catch(() => null) as { error?: string } | null)?.error;
      throw new Error(msg ?? `Could not fetch setup from ${target} (HTTP ${res.status}).`);
    }
    rawText = await readBoundedText(res);
  } else {
    source = resolve(target);
    rawText = await readFile(source, "utf8");
  }

  let parsed: unknown;
  try { parsed = JSON.parse(rawText); } catch { throw new Error(`Invalid JSON in ${target}.`); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected a Cloudroom setup JSON object.");
  const obj = parsed as Record<string, unknown>;
  if (obj.bundle && typeof obj.bundle === "object" && !Array.isArray(obj.bundle)) {
    return { bundle: obj.bundle as Record<string, unknown>, author: typeof obj.author === "string" ? obj.author : null, source };
  }
  return { bundle: obj, source };
}

function printSummary(s: SetupApplySummary): void {
  console.log(`Setup preview (${s.author ? `${s.author}'s setup` : "setup"}):`);
  if (s.settingsCount || s.uiPreferencesCount || s.keybindingsCount) {
    console.log(`  Settings:     ${s.settingsCount} general, ${s.uiPreferencesCount} UI prefs, ${s.keybindingsCount} shortcuts`);
  }
  if (s.theme) console.log(`  Theme:        ${s.theme}`);
  if (s.hasInstructions) console.log("  Instructions: custom instructions included");
  if (s.snippetsCount) console.log(`  Snippets:     ${s.snippetsCount}`);
  if (s.marketplaces.length) console.log(`  Marketplaces: ${s.marketplaces.join(", ")}`);
  if (s.bundledPlugins.length || s.thirdPartyPlugins.length) {
    console.log(`  Plugins:      ${s.bundledPlugins.length} bundled, ${s.thirdPartyPlugins.length} third-party`);
    for (const p of s.thirdPartyPlugins) console.log(`                - ${p.id} (${p.detail})`);
  }
  if (s.registrySkills.length || s.customSkills.length) {
    console.log(`  Skills:       ${[...s.registrySkills, ...s.customSkills.map((n) => `${n} (custom)`)].join(", ")}`);
  }
  const cloud = [
    s.cloudSetupLines && `setup script (${s.cloudSetupLines} lines)`,
    s.cloudRepos.length && `${s.cloudRepos.length} repo(s)`,
    s.cloudMcp.length && `MCP: ${s.cloudMcp.join(", ")}`,
    s.threadAccess && `thread access: ${s.threadAccess}`,
  ].filter(Boolean);
  if (cloud.length) console.log(`  Cloud env:    ${cloud.join(", ")}`);
  if (s.requiredEnvVars.length) console.log(`  Keys needed:  ${s.requiredEnvVars.join(", ")} (values never copied)`);
}

export function registerSetupCommands(program: Command, getUrl: () => string): void {
  const setup = program.command("setup").description("Export, share, and apply a secret-free Cloudroom setup");

  setup.command("share")
    .description("Create or update a secret-free share link (cloudroom.dev/setup/<code>) for your Cloudroom setup")
    .option("--status", "Show the active link without updating it")
    .option("--rotate", "Generate a fresh link and invalidate the old one")
    .option("--stop", "Turn off and delete your setup share link")
    .option("--json", "Print machine-readable JSON output")
    .action(action(async (opts: JsonOutputOptions & { status?: boolean; rotate?: boolean; stop?: boolean }) => {
      const mode = opts.stop ? "stop" : opts.status ? "get" : "save";
      const { share } = await createCliRoomSdk(getUrl()).cloudroom.setupShare({ action: mode, ...(opts.rotate ? { rotate: true } : {}) });
      if (outputJson(opts, { share })) return;
      if (opts.stop) return console.log("Setup share link turned off and deleted.");
      if (!share) return console.log("No active setup share link. Run `room-cli setup share` to create one.");
      const shortUrl = share.url.replace(/^https?:\/\/(?:www\.)?/u, "");
      console.log(`Share link ready (expires ${share.expiresAt.slice(0, 10)}, secret-free):\n  ${share.url}\n\nSend this to your friend's coding agent:\n  "Set up Cloudroom for me using ${shortUrl}"`);
    }));

  setup.command("export")
    .description("Export a secret-free JSON snapshot of your Cloudroom setup")
    .option("-o, --output <file>", "Write the JSON bundle to a file instead of stdout")
    .option("--json", "Print machine-readable JSON output")
    .action(action(async (opts: JsonOutputOptions & { output?: string }) => {
      const serialized = `${JSON.stringify(await createCliRoomSdk(getUrl()).cloudroom.setupExport(), null, 2)}\n`;
      if (!opts.output) return void process.stdout.write(serialized);
      const dest = resolve(opts.output);
      await writeFile(dest, serialized, "utf8");
      if (!outputJson(opts, { file: dest, bytes: Buffer.byteLength(serialized) })) {
        console.log(`Saved ${dest} (${Math.ceil(Buffer.byteLength(serialized) / 1024)} KB, secret-free).`);
      }
    }));

  setup.command("apply <url-or-file>")
    .description("Apply a shared Cloudroom setup link or JSON file after one approval click in the app")
    .option("--dry-run", "Preview what would change without applying anything")
    .option("--json", "Print machine-readable JSON output")
    .action(action(async (target: string, opts: JsonOutputOptions & { dryRun?: boolean }) => {
      const loaded = await loadSetupInput(target);
      const sdk = createCliRoomSdk(getUrl()).cloudroom;
      if (opts.dryRun) {
        const summary = await sdk.setupPreview(loaded);
        if (!outputJson(opts, summary)) printSummary(summary);
        return;
      }
      (await import("../plugin-cli-proxy.js")).allowLongRequests();
      const result = await sdk.setupApply(loaded);
      if (outputJson(opts, result)) return;
      console.log(`Applied (${result.applied.length}):`);
      for (const item of result.applied) console.log(`  ✓ ${item}`);
      if (result.skipped.length) console.log(`\nSkipped (${result.skipped.length}):\n${result.skipped.map((x) => `  - ${x}`).join("\n")}`);
      if (result.errors.length) console.log(`\nWarnings (${result.errors.length}):\n${result.errors.map((x) => `  ! ${x}`).join("\n")}`);
      const { providers, envVars, mcp, notes } = result.checklist;
      if (providers.length || envVars.length || mcp.length || notes.length) {
        console.log("\nNext (personal logins & keys — never copied):");
        if (providers.length) console.log(`  • Connect agents: ${providers.join(", ")} (Settings → Agents)`);
        if (envVars.length) console.log(`  • Set Cloud keys: ${envVars.join(", ")} (\`room-cli cloud env set NAME\`)`);
        for (const m of mcp) console.log(`  • MCP server: ${m}`);
        for (const n of notes) console.log(`  • ${n}`);
      }
    }));
}
