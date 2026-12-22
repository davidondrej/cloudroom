import type { Command } from "commander";
import { action } from "../action.js";
import { callAccount } from "./hosting.js";
import { outputJson, type JsonOutputOptions } from "./helpers.js";

type ConnectorRow = {
  id: string;
  name: string;
  url: string;
  transport: string;
  authKind: string;
  status: string;
  toolCount: number;
  lastError: string | null;
};

function parseHeaders(items: string[] | undefined): Record<string, string> | undefined {
  if (!items?.length) return undefined;
  const out: Record<string, string> = {};
  for (const item of items) {
    const idx = item.indexOf(":");
    if (idx <= 0) throw new Error(`Invalid --header "${item}". Use KEY:VALUE.`);
    out[item.slice(0, idx).trim()] = item.slice(idx + 1).trim();
  }
  return out;
}

function parseJsonArgs(raw: string | undefined): Record<string, unknown> {
  if (!raw?.trim()) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error("Arguments must be valid JSON."); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Arguments must be a JSON object.");
  return parsed as Record<string, unknown>;
}

export function registerConnectorsCommands(program: Command, getUrl: () => string): void {
  const cmd = program
    .command("connectors")
    .description("Manage and call authenticated Cloudroom Connectors (MCP servers)");

  cmd.command("list")
    .description("List connected and pending connectors")
    .option("--json", "Output raw JSON")
    .action(action(async (opts: JsonOutputOptions) => {
      const reply = await callAccount<{ connectors: ConnectorRow[] }>(getUrl(), "connectors", { action: "list" });
      if (outputJson(opts, reply)) return;
      if (!reply.connectors.length) {
        console.log("No connectors yet. Run `room-cli connectors add linear` or open Settings → Connectors.");
        return;
      }
      for (const c of reply.connectors) {
        const err = c.lastError ? ` · ${c.lastError}` : "";
        console.log(`${c.name}\t${c.status}\t${c.authKind}\t${c.toolCount} tools\t${c.url}${err}`);
      }
    }));

  cmd.command("add <name> [url]")
    .description("Add a catalog or custom remote MCP connector (e.g. `add linear` or `add custom https://...`)")
    .option("--transport <type>", "Transport: http or sse")
    .option("--auth <kind>", "Auth: auto, oauth, headers, or none", "auto")
    .option("-H, --header <key:value>", "Custom header (repeatable)", (val: string, all: string[] = []) => [...all, val])
    .option("--json", "Output raw JSON")
    .action(action(async (name: string, url: string | undefined, opts: JsonOutputOptions & { transport?: string; auth: string; header?: string[] }) => {
      const headers = parseHeaders(opts.header);
      const reply = await callAccount<{ connector: ConnectorRow }>(getUrl(), "connectors", {
        action: "add",
        name,
        ...(url ? { url } : {}),
        ...(opts.transport ? { transport: opts.transport } : {}),
        authKind: opts.auth,
        ...(headers ? { headers } : {}),
      });
      if (outputJson(opts, reply)) return;
      const c = reply.connector;
      console.log(`Added ${c.name} (${c.status}, ${c.authKind}, ${c.toolCount} tools).`);
      if (c.status === "pending" && c.authKind === "oauth") {
        console.log(`Run \`room-cli connectors connect ${c.name}\` or open Settings → Connectors to sign in.`);
      }
    }));

  cmd.command("connect <name>")
    .description("Start OAuth sign-in for a connector")
    .option("--json", "Output raw JSON")
    .action(action(async (name: string, opts: JsonOutputOptions) => {
      const reply = await callAccount<{ authorizeUrl: string; name: string }>(getUrl(), "connectors", { action: "startOAuth", name });
      if (outputJson(opts, reply)) return;
      console.log(`Open in your browser to sign in to ${reply.name}:\n${reply.authorizeUrl}`);
    }));

  cmd.command("refresh <name>")
    .description("Refresh cached tools for a connector")
    .option("--json", "Output raw JSON")
    .action(action(async (name: string, opts: JsonOutputOptions) => {
      const reply = await callAccount<{ connector: ConnectorRow }>(getUrl(), "connectors", { action: "refresh", name });
      if (outputJson(opts, reply)) return;
      console.log(`Refreshed ${reply.connector.name}: ${reply.connector.toolCount} tools (${reply.connector.status}).`);
    }));

  cmd.command("remove <name>")
    .description("Remove a connector and revoke its access everywhere")
    .option("--json", "Output raw JSON")
    .action(action(async (name: string, opts: JsonOutputOptions) => {
      const reply = await callAccount<{ removed: string }>(getUrl(), "connectors", { action: "remove", name });
      if (outputJson(opts, reply)) return;
      console.log(`Removed ${reply.removed}.`);
    }));

  cmd.command("search [query]")
    .description("Search tools across connected connectors")
    .option("--connector <name>", "Filter to one connector")
    .option("--limit <n>", "Max results", "40")
    .option("--json", "Output raw JSON")
    .action(action(async (query: string | undefined, opts: JsonOutputOptions & { connector?: string; limit: string }) => {
      const reply = await callAccount<{ connectors: string[]; tools: Array<{ connector: string; name: string; description: string }> }>(
        getUrl(),
        "connectors",
        {
          action: "search",
          query: query ?? "",
          ...(opts.connector ? { connector: opts.connector } : {}),
          limit: Number(opts.limit) || 40,
        },
      );
      if (outputJson(opts, reply)) return;
      if (!reply.tools.length) {
        console.log("No matching connector tools.");
        return;
      }
      for (const t of reply.tools) console.log(`${t.connector}/${t.name}\t${t.description.replace(/\s+/g, " ").slice(0, 120)}`);
    }));

  cmd.command("describe <connector> <tool>")
    .description("Print the input JSON schema for one connector tool")
    .action(action(async (connector: string, tool: string) => {
      outputJson({ json: true }, await callAccount(getUrl(), "connectors", { action: "describe", connector, tool }));
    }));

  cmd.command("call <connector> <tool> [jsonArgs]")
    .description("Call a tool on a connected connector")
    .option("--args <json>", "JSON object of tool arguments")
    .option("--json", "Output raw JSON")
    .action(action(async (connector: string, tool: string, jsonArgs: string | undefined, opts: JsonOutputOptions & { args?: string }) => {
      const args = parseJsonArgs(opts.args ?? jsonArgs);
      const reply = await callAccount<{ content: unknown[]; isError?: boolean; structuredContent?: unknown }>(
        getUrl(),
        "connectors",
        { action: "call", connector, tool, arguments: args },
      );
      if (reply.isError) process.exitCode = 1;
      if (outputJson(opts, reply)) return;
      const texts = (reply.content ?? [])
        .map((item) => (item && typeof item === "object" && (item as { type?: unknown }).type === "text" && typeof (item as { text?: unknown }).text === "string"
          ? (item as { text: string }).text
          : JSON.stringify(item)));
      if (!texts.length && reply.structuredContent !== undefined) texts.push(JSON.stringify(reply.structuredContent, null, 2));
      console.log(texts.join("\n") || "OK");
    }));
}
