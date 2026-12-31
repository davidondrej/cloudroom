import {
  PluginCliError,
  cliCommand,
  defineCli,
  type BbPluginApi,
  type PluginCliResult,
} from "@get-bb/plugin-sdk";

// This is command metadata, not a parallel capability registry. The installed
// plugin catalog, CLI contributions and generated skill keep ownership of
// discovery and lifecycle. No managed site record is stored in this plugin.
const capabilities = [
  {
    id: "hosting.capabilities",
    summary: "List Hosting command metadata",
    scope: "plugin",
    availability: "available",
  },
  {
    id: "hosting.describe",
    summary: "Describe one Hosting command",
    scope: "plugin",
    availability: "available",
  },
  {
    id: "hosting.publication",
    summary: "Read the selected publication only when an authoritative site grant is verified",
    scope: "managed-project",
    availability: "blocked",
  },
  {
    id: "hosting.status",
    summary: "Read scoped hosting runtime status when authorized",
    scope: "managed-project",
    availability: "blocked",
  },
  {
    id: "hosting.list",
    summary: "List authorized hosted sites when the scoped service is available",
    scope: "managed-project",
    availability: "blocked",
  },
] as const;

const capabilityVersion = 1;

function metadata(capability: (typeof capabilities)[number]) {
  return { ...capability, version: capabilityVersion, readOnly: true };
}

function jsonResult(value: unknown, exitCode = 0): PluginCliResult {
  return { exitCode, stdout: `${JSON.stringify(value, null, 2)}\n` };
}

/**
 * The native plugin caller context contains user-supplied project/thread/cwd
 * hints, not a canonical managed account/business/project/site grant.
 * The existing Rust web admin route is operator-only. Its site MCP connector
 * requires a separate site-bound bearer that this plugin does not possess.
 * Fail closed for every tenant read until a Rust-owned service derives and
 * revalidates the grant. Never infer it from IDs or fetch raw provider state.
 */
function blocked(command: "publication" | "status" | "list", json: boolean): PluginCliResult {
  const receipt = {
    ok: false,
    command: `hosting.${command}`,
    version: capabilityVersion,
    // The host only invokes CLI handlers for a loaded, enabled registration.
    // Running metadata code is not evidence of an authorized hosting runtime.
    plugin: { installed: true, enabled: true, registration: "running" },
    authorization: "unverified",
    providerConnection: "unverified",
    paidEntitlement: "unverified",
    hostingRuntime: "blocked",
    error: {
      code: "managed_scope_unavailable",
      message: "No verified managed-project hosting service or authorization.",
    },
  } as const;
  return json
    ? jsonResult(receipt, 2)
    : {
        exitCode: 2,
        stderr:
          "Hosting plugin is running, but managed-project authorization and hosting runtime are unverified. No site was read.\n",
      };
}

export default function hostingPlugin(room: BbPluginApi): void {
  room.cli.register(
    defineCli({
      name: "hosting",
      summary: "Discover bapX hosting capabilities; managed hosting is not yet verified",
      commands: {
        capabilities: cliCommand({
          summary: "List Hosting capability metadata without querying a customer site",
          options: { json: { type: "boolean", description: "Emit JSON" } },
          run({ options }) {
            const entries = capabilities.map(metadata);
            return options.json
              ? jsonResult({ ok: true, version: capabilityVersion, capabilities: entries })
              : {
                  exitCode: 0,
                  stdout: entries.map(({ id, availability, summary }) =>
                    `${id}\t${availability}\t${summary}\n`
                  ).join(""),
                };
          },
        }),
        describe: cliCommand({
          summary: "Describe one namespaced Hosting capability",
          positionals: [{ name: "capability", description: "Capability ID", required: true }],
          options: { json: { type: "boolean", description: "Emit JSON" } },
          run({ options, positionals }) {
            const capability = capabilities.find(({ id }) => id === positionals.capability);
            if (!capability) {
              // Do not echo arbitrary selectors or embedded credentials.
              throw new PluginCliError("Unknown Hosting capability.", { code: "unknown_capability" });
            }
            const entry = metadata(capability);
            return options.json
              ? jsonResult({ ok: true, capability: entry })
              : { exitCode: 0, stdout: `${entry.id}: ${entry.summary}\nScope: ${entry.scope}; read-only; ${entry.availability}\n` };
          },
        }),
        publication: cliCommand({
          summary: "Report blocked publication access until a verified site grant is available",
          options: { json: { type: "boolean", description: "Emit JSON" } },
          run({ options }) {
            return blocked("publication", options.json);
          },
        }),
        status: cliCommand({
          summary: "Report blocked runtime and managed-project authorization",
          options: { json: { type: "boolean", description: "Emit JSON" } },
          run({ options }) {
            return blocked("status", options.json);
          },
        }),
        list: cliCommand({
          summary: "List sites only when a canonical managed grant is available (currently blocked)",
          options: { json: { type: "boolean", description: "Emit JSON" } },
          run({ options }) {
            return blocked("list", options.json);
          },
        }),
      },
    }),
  );
}
