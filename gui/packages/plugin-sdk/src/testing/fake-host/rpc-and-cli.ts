import { CronExpressionParser } from "cron-parser";
import type {
  ExperimentalPluginRpcCaller,
  PluginBackground,
  PluginCli,
  PluginCliContext,
  PluginCliExecutionResult,
  PluginRpc,
} from "@cloudroom/plugin-sdk";
import {
  enforcePluginCliOutputLimit,
  normalizeCliRegistration,
  normalizeRpcJsonResult,
  normalizeRpcRegistration,
  pluginCliCollisionWarning,
  validateBackgroundServiceRegistration,
  validateRpcValue,
  validateScheduleRegistration,
} from "../../internal/host-policy.js";
import {
  formatError,
  isNeedsConfigurationError,
  roundTripJson,
  throwRpcFailure,
  type FakeHostState,
} from "./state.js";

export function buildRpcApi(state: FakeHostState): PluginRpc {
  return {
    register(contract, handlers, registrationOptions) {
      state.assertLive();
      const entries = normalizeRpcRegistration(
        contract,
        handlers,
        state.rpcHandlers,
        registrationOptions,
      );
      for (const [name, record] of entries) {
        state.rpcHandlers.set(name, record);
      }
    },
  };
}

export async function invokeFakeRpc(
  state: FakeHostState,
  method: string,
  input?: unknown,
  options: { experimental_caller?: ExperimentalPluginRpcCaller } = {},
): Promise<unknown> {
  const record = state.rpcHandlers.get(method);
  if (record === undefined) {
    return throwRpcFailure({
      code: "unknown_method",
      message: `plugin "${state.pluginId}" has no rpc method "${method}"`,
    });
  }
  const wireInput =
    input === undefined ? null : roundTripJson(input, `rpc "${method}" input`);
  const parsedInput = await validateRpcValue(
    record.inputSchema,
    wireInput,
    "input",
    throwRpcFailure,
  );
  let rawOutput: unknown;
  try {
    rawOutput = await record.handler(parsedInput as never, {
      experimental_caller: options.experimental_caller ?? { kind: "client" },
    });
  } catch (error) {
    return throwRpcFailure({
      code: "handler_error",
      message: formatError(error),
    });
  }
  const parsedOutput = await validateRpcValue(
    record.outputSchema,
    rawOutput,
    "output",
    throwRpcFailure,
  );
  return normalizeRpcJsonResult(parsedOutput, throwRpcFailure);
}

export function buildCliApi(state: FakeHostState): PluginCli {
  return {
    register(registration) {
      state.assertLive();
      const record = normalizeCliRegistration(
        registration,
        state.cliRegistration !== null,
      );
      state.cliRegistration = record;
      const collisionWarning = pluginCliCollisionWarning(
        state.pluginId,
        record.name,
      );
      if (collisionWarning !== null) {
        state.emitLog("warn", collisionWarning);
      }
    },
  };
}

export async function executeFakeCli(
  state: FakeHostState,
  argv: string[],
  ctx: PluginCliContext = {},
): Promise<PluginCliExecutionResult> {
  const registration = state.cliRegistration;
  if (registration === null) {
    throw new Error(`plugin "${state.pluginId}" registers no CLI command`);
  }
  const jsonMode = argv.includes("--json");
  try {
    const result = await registration.run(argv, ctx);
    if (typeof result?.exitCode !== "number") {
      throw new Error(
        "cli run() must return { exitCode: number, stdout?, stderr? }",
      );
    }
    return enforcePluginCliOutputLimit(
      {
        exitCode: result.exitCode,
        stdout: typeof result.stdout === "string" ? result.stdout : "",
        stderr: typeof result.stderr === "string" ? result.stderr : "",
      },
      jsonMode,
    );
  } catch (error) {
    return enforcePluginCliOutputLimit(
      {
        exitCode: 1,
        stdout: "",
        stderr: `bb ${registration.name} failed: ${formatError(error)}`,
      },
      jsonMode,
    );
  }
}

export function buildBackgroundApi(state: FakeHostState): PluginBackground {
  return {
    service(name, service) {
      state.assertLive();
      state.services.push(
        validateBackgroundServiceRegistration(name, service, state.services),
      );
    },
    schedule(name, cron, fn) {
      state.assertLive();
      state.schedules.push(
        validateScheduleRegistration(
          name,
          cron,
          fn,
          state.schedules,
          (expression) => {
            CronExpressionParser.parse(expression);
          },
        ),
      );
    },
  };
}

export function startFakeService(
  state: FakeHostState,
  name: string,
): { controller: AbortController; done: Promise<void> } {
  const service = state.services.find((entry) => entry.name === name);
  if (service === undefined) {
    throw new Error(`no background service "${name}" is registered`);
  }
  const controller = new AbortController();
  state.serviceControllers.push(controller);
  let execution: Promise<void>;
  try {
    execution = Promise.resolve(service.start(controller.signal)).then(
      () => undefined,
    );
  } catch (error) {
    execution = Promise.reject(error);
  }
  const done = execution.catch((error: unknown) => {
    if (isNeedsConfigurationError(error)) {
      state.needsConfigurationMessages.push(error.message);
      return undefined;
    }
    throw error;
  });
  return { controller, done };
}

export async function executeFakeSchedule(
  state: FakeHostState,
  name: string,
): Promise<void> {
  const schedule = state.schedules.find((entry) => entry.name === name);
  if (schedule === undefined) {
    throw new Error(`no schedule "${name}" is registered`);
  }
  await schedule.fn();
}
