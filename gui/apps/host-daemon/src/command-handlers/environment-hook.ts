import {
  DEFAULT_ENV_SETUP_SCRIPT_NAME,
  DEFAULT_ENV_TEARDOWN_SCRIPT_NAME,
} from "@cloudroom/domain";
import {
  CommandDispatchError,
  type CommandDispatchOptions,
  type CommandOf,
} from "../command-dispatch-support.js";
import {
  readEnvironmentHookScripts,
  removeEnvironmentHookScripts,
} from "../environment-hook-scripts.js";
import {
  LifecycleScriptTerminationUnverifiedError,
  runSetupScript,
  runTeardownScript,
} from "../environment-lifecycle-script.js";

interface RunningHook {
  readonly controller: AbortController;
  readonly done: Promise<Record<string, never>>;
  readonly path: string;
  readonly kind: "setup" | "teardown";
  terminationUnverified: boolean;
}

type HookSlot = RunningHook | "cancelled";

const hookRegistryByRuntime = new WeakMap<object, Map<string, HookSlot>>();

function registryFor(options: CommandDispatchOptions): Map<string, HookSlot> {
  let table = hookRegistryByRuntime.get(options.runtimeManager);
  if (!table) {
    table = new Map<string, HookSlot>();
    hookRegistryByRuntime.set(options.runtimeManager, table);
  }
  return table;
}

export async function runEnvironmentHook(
  command: CommandOf<"environment.hook.run">,
  options: CommandDispatchOptions,
): Promise<Record<string, never>> {
  const table = registryFor(options);
  const existing = table.get(command.operationId);

  if (existing === "cancelled") {
    throw new CommandDispatchError(
      "environment_hook_unknown",
      "Environment hook cancelled before dispatch",
    );
  }
  if (existing !== undefined) {
    if (existing.path !== command.path || existing.kind !== command.kind) {
      throw new Error("Environment hook identity mismatch");
    }
    return existing.done;
  }
  if (command.resumeOnly) {
    throw new CommandDispatchError(
      "environment_hook_unknown",
      "Environment hook outcome is unknown after daemon restart",
    );
  }

  const controller = new AbortController();
  const emitProgress = (entry: {
    type: "step" | "output";
    text: string;
    status?: "started" | "completed" | "failed";
  }): void => {
    options.emitEnvironmentHookProgress?.({
      type: "environment.hook.progress",
      operationId: command.operationId,
      entry: {
        type: entry.type,
        text: entry.text,
        status: entry.status ?? null,
      },
    });
  };

  let slot!: RunningHook;
  const done = Promise.resolve().then(
    async (): Promise<Record<string, never>> => {
      const runner =
        command.kind === "setup" ? runSetupScript : runTeardownScript;
      try {
        // Only execute hook scripts captured from Git when the environment was first set up.
        const savedScripts = await readEnvironmentHookScripts(
          options.dataDir,
          command.environmentId,
        );
        if (savedScripts === null) {
          const scriptName =
            command.kind === "setup"
              ? DEFAULT_ENV_SETUP_SCRIPT_NAME
              : DEFAULT_ENV_TEARDOWN_SCRIPT_NAME;
          emitProgress({
            type: "output",
            text: `Skipped ${scriptName}: this environment was set up before Cloudroom saved its hooks from Git, so there is no copy it may run.`,
          });
          return {};
        }
        const shellEnv = options.runtimeManager.getShellEnv();
        await runner({
          workspacePath: command.path,
          script:
            command.kind === "setup"
              ? savedScripts.setup
              : savedScripts.teardown,
          dataDir: options.dataDir,
          contributedEnv: command.contributedEnv,
          env: { ...process.env, ...shellEnv },
          timeoutMs: command.timeoutMs,
          shellPath: shellEnv.PATH,
          signal: controller.signal,
          onProgress: emitProgress,
        });
      } catch (thrown) {
        if (thrown instanceof LifecycleScriptTerminationUnverifiedError) {
          slot.terminationUnverified = true;
        }
        throw new Error(
          thrown instanceof Error ? thrown.message : String(thrown),
        );
      } finally {
        if (command.kind === "teardown") {
          await removeEnvironmentHookScripts(
            options.dataDir,
            command.environmentId,
          ).catch(() => undefined);
        }
      }
      return {};
    },
  );

  slot = {
    controller,
    done,
    path: command.path,
    kind: command.kind,
    terminationUnverified: false,
  };
  table.set(command.operationId, slot);
  return done;
}

export async function cancelEnvironmentHook(
  command: CommandOf<"environment.hook.cancel">,
  options: CommandDispatchOptions,
): Promise<{ status: "unknown" | "terminated" }> {
  const table = registryFor(options);
  const slot = table.get(command.operationId);
  if (slot === undefined || slot === "cancelled") {
    table.set(command.operationId, "cancelled");
    return { status: "unknown" };
  }
  slot.controller.abort();
  await slot.done.catch(() => undefined);
  return {
    status: slot.terminationUnverified ? "unknown" : "terminated",
  };
}
