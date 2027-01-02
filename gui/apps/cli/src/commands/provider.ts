import { Command } from "commander";
import type { AvailableModel } from "@cloudroom/domain";
import type { SystemProviderInfo } from "@cloudroom/server-contract";
import { action } from "../action.js";
import { createCliRoomSdk } from "../client.js";
import {
  resolveContextProjectId,
  resolveExplicitIdFlag,
} from "../context-env.js";
import { columnWidths, printBorderlessTable } from "../table.js";
import { outputJson } from "./helpers.js";
import { resolveMachineEnvironmentRouting } from "./machine.js";

function attachRoutingFlags(cmd: Command): Command {
  return cmd
    .option("--machine <id-or-name>", "Machine whose providers should be used")
    .option("--host <id-or-name>", "Alias for --machine")
    .option(
      "--environment <id>",
      "Environment whose machine providers should be used",
    );
}

function mergeSelectedModel(
  models: AvailableModel[],
  selectedOnly: AvailableModel[],
  wanted?: string,
): AvailableModel[] {
  if (!wanted || models.some((m) => m.model === wanted)) return models;
  const extra = selectedOnly.find((m) => m.model === wanted);
  return extra ? [extra, ...models] : models;
}

function renderProviders(list: SystemProviderInfo[]): void {
  const rows = list.map((p) => [p.id, p.displayName]);
  printBorderlessTable(
    { head: ["ID", "Name"], colWidths: columnWidths(rows, [4, 4]) },
    rows,
  );
}

function renderModels(models: AvailableModel[], providerId?: string): void {
  if (providerId) console.log(`Models for ${providerId}:`);
  // Rates the JSON already has, for models billed in Cloud Credits such as Uncensored's (#4303).
  const priced = models.some((m) => m.modelInfo?.creditsPer1M);
  const rows = models.map((m) => {
    const row = [m.model, m.displayName ?? m.model, m.isDefault ? "*" : ""];
    if (!priced) return row;
    const c = m.modelInfo?.creditsPer1M;
    const cached =
      c?.cachedInput !== undefined ? `, cached in ${c.cachedInput}` : "";
    return [...row, c ? `in ${c.input}, out ${c.output}${cached}` : ""];
  });
  const head = ["Model", "Name", "Default"];
  if (priced) head.push("Credits per 1M tokens");
  printBorderlessTable(
    {
      head,
      colWidths: columnWidths(
        rows,
        head.map((h) => h.length),
      ),
      trimTrailingWhitespace: true,
    },
    rows,
  );
}

export function registerProviderCommands(
  program: Command,
  getUrl: () => string,
): void {
  const provider = program
    .command("provider")
    .description("Inspect, disconnect, remove, and restore providers");

  attachRoutingFlags(provider.command("list"))
    .description("List available providers")
    .option(
      "--installable",
      "List providers that can be installed on the machine instead",
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (opts: {
          environment?: string;
          host?: string;
          installable?: boolean;
          json?: boolean;
          machine?: string;
        }) => {
          const url = getUrl();
          const sdk = createCliRoomSdk(url);
          const routing = await resolveMachineEnvironmentRouting(opts, url);
          const list = opts.installable
            ? await sdk.providers.installable(routing)
            : await sdk.providers.list(routing);
          if (outputJson(opts, list)) return;
          if (list.length === 0) {
            console.log(
              opts.installable
                ? "No providers to install"
                : "No providers available",
            );
            return;
          }
          renderProviders(list);
        },
      ),
    );

  attachRoutingFlags(provider.command("models [providerId]"))
    .description("List available models for a provider")
    .option("--json", "Print machine-readable JSON output")
    .option(
      "--project <id>",
      "List the models a new thread in this project gets (default: this thread's project)",
    )
    .option(
      "--restart",
      "Restart this provider's model discovery without stopping threads",
    )
    .option(
      "--selected-model <model>",
      "Include a selected-only model if it matches",
    )
    .action(
      action(
        async (
          providerId: string | undefined,
          opts: {
            environment?: string;
            host?: string;
            json?: boolean;
            machine?: string;
            project?: string;
            restart?: boolean;
            selectedModel?: string;
          },
        ) => {
          if (opts.restart && !providerId) {
            throw new Error("--restart requires a provider ID");
          }
          const url = getUrl();
          const sdk = createCliRoomSdk(url);
          const routing = await resolveMachineEnvironmentRouting(opts, url);
          const explicitProject = resolveExplicitIdFlag({
            flagName: "--project",
            value: opts.project,
          });
          const fallbackProject =
            explicitProject === undefined
              ? resolveContextProjectId()
              : undefined;

          const queryModels = (projectId?: string) => {
            const proj = projectId !== undefined ? { projectId } : {};
            if (opts.restart && providerId) {
              return sdk.providers.restartModelDiscovery({
                ...routing,
                ...proj,
                providerId,
              });
            }
            return sdk.providers.models({
              ...routing,
              ...proj,
              ...(providerId ? { providerId } : {}),
            });
          };

          // Query with the current project first because project config can filter models, falling back to global if empty/failed (#1236).
          const execOpts =
            fallbackProject !== undefined
              ? await queryModels(fallbackProject).then(
                  (r) => (r.models.length > 0 ? r : queryModels(undefined)),
                  () => queryModels(undefined),
                )
              : await queryModels(explicitProject);

          // Reject unknown provider IDs instead of silently printing the default provider's models (#479).
          if (
            providerId &&
            execOpts.providers.length > 0 &&
            !execOpts.providers.some((p) => p.id === providerId)
          ) {
            const known = execOpts.providers.map((p) => p.id).join(", ");
            throw new Error(
              `Unknown provider "${providerId}". Use one of: ${known}.`,
            );
          }
          const err = execOpts.modelLoadError;
          // An offline or suspended machine lists nothing: say how to bring it back, not that its CLI failed (#3519).
          const offline =
            err?.hostUnavailable === "suspended"
              ? `the machine is suspended. Resume it with \`room-cli machine resume ${routing.hostId ?? "<machine>"}\`, then try again`
              : err?.hostUnavailable === "disconnected"
                ? "the machine is offline. Check that it is awake, online and running Cloudroom, then try again"
                : undefined;
          if (opts.restart && err) {
            throw new Error(
              `Model discovery still failed for ${providerId}: ${offline ?? err.updateHint ?? err.detail ?? err.code}`,
            );
          }

          const models = mergeSelectedModel(
            execOpts.models,
            execOpts.selectedOnlyModels,
            opts.selectedModel,
          );
          if (outputJson(opts, models)) return;
          if (models.length === 0) {
            const current = execOpts.providers.find((p) => p.id === providerId);
            const missing = execOpts.providers.find(
              (p) => p.id === err?.providerId,
            );
            const name = missing?.displayName ?? err?.providerId;
            const reason =
              offline ??
              (err?.code === "provider_unavailable"
                ? "its plugin failed to load"
                : err?.code === "timeout"
                  ? "its CLI timed out"
                  : "its CLI failed to start or answer");
            // Recommend reinstalling rather than signing in when the provider binary itself is missing (#907).
            // Only a signed-out CLI, or an empty catalog, gets the sign-in hint; a broken or slow one says why (#3519).
            const hint =
              err?.code === "missing_executable"
                ? `${name} can't start: its CLI, or a file it needs, is missing. Reinstall it${missing?.strings?.installUrl ? ` (${missing.strings.installUrl})` : ""}.`
                : (err?.updateHint ??
                  (!err || err.code === "auth_required"
                    ? current?.strings?.signInHint
                    : `${name} can't list models: ${reason}.${err.detail ? ` Its error: ${err.detail}` : ""}`));
            console.log(
              hint ? `No models available. ${hint}` : "No models available",
            );
            return;
          }
          renderModels(models, providerId);
        },
      ),
    );

  provider
    .command("disconnect <providerId>")
    .description(
      "Sign Claude Code, Codex, Grok Build, or Cursor out on this computer and in Cloud, and remove added accounts",
    )
    .action(
      action(async (providerId: string) => {
        await createCliRoomSdk(getUrl()).cloudroom.disconnectAgent(providerId, {
          remove: false,
        });
        console.log(`${providerId} disconnected`);
      }),
    );

  provider
    .command("remove <providerId>")
    .description("Disconnect an agent and hide it from new threads")
    .action(
      action(async (providerId: string) => {
        await createCliRoomSdk(getUrl()).cloudroom.disconnectAgent(providerId, {
          remove: true,
        });
        console.log(
          `${providerId} removed. Undo with: provider restore ${providerId}`,
        );
      }),
    );

  provider
    .command("restore <providerId>")
    .description("Show a removed agent again and let its login copy again")
    .action(
      action(async (providerId: string) => {
        await createCliRoomSdk(getUrl()).cloudroom.restoreAgent(providerId);
        console.log(`${providerId} restored`);
      }),
    );
}
