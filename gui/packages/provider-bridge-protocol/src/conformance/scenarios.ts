import {
  getThreadEventScopeTurnId,
  isThreadEventWithItem,
  parseNamespacedGlyph,
  type PromptInput,
  type ThreadEvent,
  threadEventSchema,
} from "@cloudroom/domain";
import { z } from "zod";
import { ASSEMBLER_GRAMMAR_VERSIONS } from "../assembler/delta-assembler.js";
import {
  BRIDGE_JSON_RPC_ERRORS,
  BRIDGE_REQUEST_METHODS,
  type BridgeCapabilities,
  bridgeErrorDataSchema,
  initializeResultSchema,
  negotiateGrammarVersion,
  PROVIDER_BRIDGE_PROTOCOL_VERSION,
  THREAD_EVENT_GRAMMAR_RULES,
  ThreadEventGrammar,
  threadIdentityResultSchema,
} from "../index.js";
import {
  type ConformanceClient,
  type JsonRpcWireMessage,
  nextConformanceClientRequestId,
} from "./client.js";
import type { ConformanceCheckResult } from "./types.js";

export interface ConformanceSessionFixture {
  cwd: string;
  promptInput: PromptInput[];
  zeroWorkPromptInput?: PromptInput[];
  interruptiblePromptInput?: PromptInput[];
  options?: Record<string, unknown>;
  icons?: { pluginId: string; names: readonly string[] };
}

interface ScenarioContext {
  client: ConformanceClient;
  fixture: ConformanceSessionFixture;
  resolveProviderTurnId: (
    threadId: string,
    roomTurnId: string,
  ) => string | undefined;
  fork: BridgeCapabilities["fork"];
  providerThreadId?: string;
}

const IDENTITY_RESULT_SHAPE = "{ providerThreadId, sessionRestorable? }";
const START_PREREQ_DETAIL = "prerequisite session/start-identity failed";

const CHECKS = {
  itemOpensBeforeDelta: {
    id: "item/opens-before-delta",
    title: "every item's first event is item/started",
  },
  presentationIcons: {
    id: "presentation/icon-namespaced-declared",
    title:
      "every namespaced presentation glyph names one of the plugin's declared icons",
  },
  rpcUnknownMethod: {
    id: "rpc/unknown-method",
    title: "unknown method answers METHOD_NOT_FOUND",
  },
  rpcInvalidParams: {
    id: "rpc/invalid-params",
    title: "schema-invalid params answer INVALID_PARAMS, never dropped",
  },
  rpcNonJsonIgnored: {
    id: "rpc/non-json-ignored",
    title: "a non-JSON line is ignored and the bridge stays alive",
  },
  rpcResponseNotRequest: {
    id: "rpc/response-not-request",
    title: "a response-shaped line is not treated as a request",
  },
  handshakeInit: {
    id: "handshake/initialize",
    title: "initialize answers a versioned handshake with capabilities",
  },
  skillsConfigure: {
    id: "skills/configure-declared",
    title:
      "skills/configure is handled iff the handshake declares skills.configure",
  },
  startIdentity: {
    id: "session/start-identity",
    title: "thread/start returns a provider thread identity",
  },
  turnLifecycle: {
    id: "turn/lifecycle",
    title: "an accepted turn starts and settles",
  },
  eventsSchemaValid: {
    id: "events/schema-valid",
    title: "every assembled event is a valid ThreadEvent",
  },
  releaseNotInterrupted: {
    id: "stop/release-not-interrupted",
    title: "a release stop never fabricates an interruption",
  },
  resumeIdentity: {
    id: "session/resume-identity",
    title: "thread/resume returns a provider thread identity",
  },
  resumeIdUniqueness: {
    id: "session/resume-id-uniqueness",
    title: "turn and item ids never repeat across a resume",
  },
  forkIdentity: {
    id: "session/fork-identity",
    title:
      "thread/fork returns a provider thread identity for the forked session",
  },
  threadsIndependent: {
    id: "session/threads-independent",
    title: "requests on different threads are independent",
  },
  interruptSettles: {
    id: "stop/interrupt-settles-before-result",
    title: "thread/stop {interrupt} settles the turn before it is answered",
  },
  archivedRecovery: {
    id: "recovery/session-archived",
    title:
      "resuming an archived session is rejected with a sessionArchived hint",
  },
  zeroWorkSettles: {
    id: "turn/settles-without-activity",
    title: "a turn the provider completes without activity still settles",
  },
} as const;

type CheckSpec = { readonly id: string; readonly title: string };

function passCheck(spec: CheckSpec): ConformanceCheckResult {
  return { id: spec.id, title: spec.title, status: "pass", detail: "" };
}

function failCheck(spec: CheckSpec, detail: string): ConformanceCheckResult {
  return { id: spec.id, title: spec.title, status: "fail", detail };
}

function skipCheck(spec: CheckSpec, detail: string): ConformanceCheckResult {
  return { id: spec.id, title: spec.title, status: "skipped", detail };
}

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
    .join("; ");
}

function formatIdentityProblem(
  parsed: z.ZodSafeParseError<unknown>,
  rawResult: unknown,
): string {
  return `the result must be ${IDENTITY_RESULT_SHAPE} — the runtime adopts no session without providerThreadId on the result (a thread/identity notification does not substitute for it); issues: ${formatZodIssues(parsed.error)} (got ${JSON.stringify(rawResult)})`;
}

function fixtureOptions(
  fixture: ConformanceSessionFixture,
): Record<string, unknown> {
  return (
    fixture.options ?? {
      permissionMode: "full",
      permissionScope: "full",
      approvalReviewer: null,
      permissionEscalation: null,
    }
  );
}

function eventsForThread(
  context: ScenarioContext,
  threadId: string,
): ThreadEvent[] {
  context.client.drainIntoLog();
  return context.client.events
    .filter((entry) => entry.threadId === threadId)
    .map((entry) => entry.event);
}

const persistedEventSchema = z.preprocess(
  (event) => JSON.parse(JSON.stringify(event)),
  threadEventSchema,
);

function responseErrorCode(
  message: JsonRpcWireMessage | null,
): number | undefined {
  return typeof message?.error?.code === "number"
    ? message.error.code
    : undefined;
}

export function checkItemOpensBeforeDelta(
  events: ThreadEvent[],
): ConformanceCheckResult {
  const grammar = new ThreadEventGrammar();
  for (const event of events) {
    const verdict = grammar.observe(event);
    if (
      verdict.kind === "violation" &&
      verdict.rule === THREAD_EVENT_GRAMMAR_RULES.itemOpensBeforeDelta
    ) {
      return failCheck(CHECKS.itemOpensBeforeDelta, verdict.reason);
    }
  }
  if (events.length === 0) {
    return skipCheck(CHECKS.itemOpensBeforeDelta, "no events to inspect");
  }
  return passCheck(CHECKS.itemOpensBeforeDelta);
}

export function checkPresentationIconsDeclared(
  events: ThreadEvent[],
  icons: { pluginId: string; names: readonly string[] },
): ConformanceCheckResult {
  const declared = new Set(icons.names);
  let inspected = 0;

  for (const event of events) {
    if (!isThreadEventWithItem(event)) continue;
    if (event.item.type === "toolCall" && event.item.server === "bb") continue;
    const glyph =
      "presentation" in event.item
        ? event.item.presentation?.icon.glyph
        : undefined;
    if (glyph === undefined) continue;

    inspected += 1;
    const namespaced = parseNamespacedGlyph(glyph);
    if (namespaced === null) continue;

    if (
      namespaced.pluginId !== icons.pluginId ||
      !declared.has(namespaced.name)
    ) {
      const declaredList =
        icons.names.length === 0 ? "none" : icons.names.join(", ");
      return failCheck(
        CHECKS.presentationIcons,
        `${event.type} ${event.item.type} "${event.item.id}" names presentation.icon "${glyph}", which is not an icon declared by plugin "${icons.pluginId}" (declared: ${declaredList}); the server would persist it as provider/unhandled`,
      );
    }
  }

  if (inspected === 0) {
    return skipCheck(
      CHECKS.presentationIcons,
      "no item carried a presentation to inspect",
    );
  }
  return passCheck(CHECKS.presentationIcons);
}

export async function runRpcHygieneScenarios(
  client: ConformanceClient,
): Promise<ConformanceCheckResult[]> {
  const results: ConformanceCheckResult[] = [];
  let answersUnknownMethods = false;

  const unknownId = client.request(
    "bb/conformance/definitely-unknown-method",
    {},
  );
  const unknownResp = await client.waitForResponse(unknownId);
  if (unknownResp === null) {
    results.push(
      failCheck(CHECKS.rpcUnknownMethod, "request was silently dropped"),
    );
  } else {
    answersUnknownMethods = true;
    results.push(
      responseErrorCode(unknownResp) === BRIDGE_JSON_RPC_ERRORS.METHOD_NOT_FOUND
        ? passCheck(CHECKS.rpcUnknownMethod)
        : failCheck(
            CHECKS.rpcUnknownMethod,
            `answered with ${JSON.stringify(unknownResp.error ?? unknownResp.result)}`,
          ),
    );
  }

  const invalidId = client.request(BRIDGE_REQUEST_METHODS.threadStop, {});
  const invalidResp = await client.waitForResponse(invalidId);
  if (invalidResp === null) {
    results.push(
      failCheck(CHECKS.rpcInvalidParams, "request was silently dropped"),
    );
  } else {
    results.push(
      responseErrorCode(invalidResp) === BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS
        ? passCheck(CHECKS.rpcInvalidParams)
        : failCheck(
            CHECKS.rpcInvalidParams,
            `answered with ${JSON.stringify(invalidResp.error ?? invalidResp.result)}`,
          ),
    );
  }

  if (!answersUnknownMethods) {
    const detail = "aliveness probe unavailable: bridge drops unknown methods";
    results.push(
      skipCheck(CHECKS.rpcNonJsonIgnored, detail),
      skipCheck(CHECKS.rpcResponseNotRequest, detail),
    );
    return results;
  }

  client.sendRaw("this is { not json");
  const probe1 = await client.waitForResponse(
    client.request("bb/conformance/alive-probe", {}),
  );
  results.push(
    probe1 === null
      ? failCheck(CHECKS.rpcNonJsonIgnored, "bridge stopped answering")
      : passCheck(CHECKS.rpcNonJsonIgnored),
  );

  client.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: 999_999, result: {} }));
  const probe2 = await client.waitForResponse(
    client.request("bb/conformance/alive-probe", {}),
  );
  const echoedError = client
    .responsesFor(999_999)
    .some((msg) => msg.error !== undefined);
  if (probe2 === null) {
    results.push(
      failCheck(CHECKS.rpcResponseNotRequest, "bridge stopped answering"),
    );
  } else if (echoedError) {
    results.push(
      failCheck(
        CHECKS.rpcResponseNotRequest,
        "bridge answered an unsolicited response with an error",
      ),
    );
  } else {
    results.push(passCheck(CHECKS.rpcResponseNotRequest));
  }

  return results;
}

export interface HandshakeScenarioOutcome {
  results: ConformanceCheckResult[];
  capabilities: BridgeCapabilities | null;
}

async function runSkillsConfigureScenario(
  client: ConformanceClient,
  declared: boolean,
): Promise<ConformanceCheckResult> {
  const id = client.request(BRIDGE_REQUEST_METHODS.skillsConfigure, {
    roots: [],
  });
  const response = await client.waitForResponse(id);
  if (response === null) {
    return failCheck(
      CHECKS.skillsConfigure,
      "skills/configure was not answered",
    );
  }
  if (declared) {
    return response.error === undefined
      ? passCheck(CHECKS.skillsConfigure)
      : failCheck(
          CHECKS.skillsConfigure,
          `the handshake declares skills.configure but the request failed: ${JSON.stringify(response.error)}`,
        );
  }
  return responseErrorCode(response) === BRIDGE_JSON_RPC_ERRORS.METHOD_NOT_FOUND
    ? passCheck(CHECKS.skillsConfigure)
    : failCheck(
        CHECKS.skillsConfigure,
        `the handshake does not declare skills.configure, yet the bridge answered the request with ${JSON.stringify(response.error ?? response.result)}; declare it (the runtime never sends an undeclared request)`,
      );
}

export async function runHandshakeScenario(
  client: ConformanceClient,
): Promise<HandshakeScenarioOutcome> {
  const id = client.request(BRIDGE_REQUEST_METHODS.initialize, {
    protocolVersion: PROVIDER_BRIDGE_PROTOCOL_VERSION,
    client: { name: "bb-conformance", version: "0.0.1" },
    grammarVersions: ASSEMBLER_GRAMMAR_VERSIONS,
  });
  const response = await client.waitForResponse(id);
  const abort = (detail: string): HandshakeScenarioOutcome => ({
    results: [failCheck(CHECKS.handshakeInit, detail)],
    capabilities: null,
  });

  if (response === null) return abort("no response");

  const parsed = initializeResultSchema.safeParse(response.result);
  if (!parsed.success) {
    return abort(
      `result did not parse: ${formatZodIssues(parsed.error)} (got ${JSON.stringify(response.result ?? response.error)})`,
    );
  }
  if (parsed.data.protocolVersion !== PROVIDER_BRIDGE_PROTOCOL_VERSION) {
    return abort(
      `bridge answered protocol version ${parsed.data.protocolVersion}; this kit (and the runtime) require ${PROVIDER_BRIDGE_PROTOCOL_VERSION}`,
    );
  }
  const [bridgeMin, bridgeMax] = parsed.data.capabilities.grammarVersions;
  if (
    negotiateGrammarVersion(
      ASSEMBLER_GRAMMAR_VERSIONS,
      parsed.data.capabilities.grammarVersions,
    ) === null
  ) {
    const [rtMin, rtMax] = ASSEMBLER_GRAMMAR_VERSIONS;
    return abort(
      `bridge reported grammarVersions [${bridgeMin}, ${bridgeMax}]; the runtime's assembler speaks [${rtMin}, ${rtMax}], so the handshake would be refused`,
    );
  }

  const skillsResult = await runSkillsConfigureScenario(
    client,
    parsed.data.capabilities.skills.configure,
  );
  return {
    results: [passCheck(CHECKS.handshakeInit), skillsResult],
    capabilities: parsed.data.capabilities,
  };
}

async function runStartIdentityScenario(
  context: ScenarioContext,
  threadId: string,
): Promise<ConformanceCheckResult> {
  const { client, fixture } = context;
  const id = client.request(BRIDGE_REQUEST_METHODS.threadStart, {
    threadId,
    cwd: fixture.cwd,
    options: fixtureOptions(fixture),
    instructionMode: "append",
  });
  const response = await client.waitForResponse(id);
  if (response === null) return failCheck(CHECKS.startIdentity, "no response");
  if (response.error !== undefined) {
    return failCheck(
      CHECKS.startIdentity,
      `error: ${JSON.stringify(response.error)}`,
    );
  }
  const parsed = threadIdentityResultSchema.safeParse(response.result);
  if (!parsed.success) {
    return failCheck(
      CHECKS.startIdentity,
      formatIdentityProblem(parsed, response.result),
    );
  }
  context.providerThreadId = parsed.data.providerThreadId;
  return passCheck(CHECKS.startIdentity);
}

async function runFirstTurnScenarios(
  context: ScenarioContext,
  threadId: string,
): Promise<ConformanceCheckResult[]> {
  if (context.providerThreadId === undefined) {
    return [
      skipCheck(CHECKS.turnLifecycle, START_PREREQ_DETAIL),
      skipCheck(CHECKS.eventsSchemaValid, START_PREREQ_DETAIL),
      skipCheck(CHECKS.itemOpensBeforeDelta, START_PREREQ_DETAIL),
    ];
  }
  const { client, fixture } = context;
  const reqId = client.request(BRIDGE_REQUEST_METHODS.turnStart, {
    threadId,
    providerThreadId: context.providerThreadId,
    input: fixture.promptInput,
    clientRequestId: nextConformanceClientRequestId(),
    options: fixtureOptions(fixture),
  });

  const started = await client.waitFor(() =>
    eventsForThread(context, threadId).find((e) => e.type === "turn/started"),
  );
  const completed = await client.waitFor(() =>
    eventsForThread(context, threadId).find((e) => e.type === "turn/completed"),
  );
  await client.waitForResponse(reqId);

  const results: ConformanceCheckResult[] = [];
  if (started === null) {
    results.push(
      failCheck(CHECKS.turnLifecycle, "no turn/started event arrived"),
    );
  } else if (completed === null) {
    results.push(
      failCheck(CHECKS.turnLifecycle, "turn never settled (no turn/completed)"),
    );
  } else {
    results.push(passCheck(CHECKS.turnLifecycle));
  }

  client.drainIntoLog();
  const invalid = client.events.filter(
    (entry) => !persistedEventSchema.safeParse(entry.event).success,
  );
  results.push(
    invalid.length === 0
      ? passCheck(CHECKS.eventsSchemaValid)
      : failCheck(
          CHECKS.eventsSchemaValid,
          `${invalid.length} assembled event(s) failed validation; first: ${JSON.stringify(invalid[0]?.event).slice(0, 400)}`,
        ),
  );

  const currentEvents = eventsForThread(context, threadId);
  results.push(checkItemOpensBeforeDelta(currentEvents));
  if (fixture.icons !== undefined) {
    results.push(checkPresentationIconsDeclared(currentEvents, fixture.icons));
  }
  return results;
}

async function runReleaseStopScenario(
  context: ScenarioContext,
  threadId: string,
): Promise<ConformanceCheckResult> {
  if (context.providerThreadId === undefined) {
    return skipCheck(CHECKS.releaseNotInterrupted, START_PREREQ_DETAIL);
  }
  const { client } = context;
  const beforeCount = eventsForThread(context, threadId).length;
  const id = client.request(BRIDGE_REQUEST_METHODS.threadStop, {
    threadId,
    providerThreadId: context.providerThreadId,
    intent: "release",
    activeTurnId: null,
  });
  const response = await client.waitForResponse(id);
  await client.settle(150);

  const emitted = eventsForThread(context, threadId).slice(beforeCount);
  const fabricated = emitted.find(
    (e) =>
      e.type === "system/thread/interrupted" ||
      (e.type === "turn/completed" && e.status === "interrupted"),
  );
  if (response === null) {
    return failCheck(
      CHECKS.releaseNotInterrupted,
      "no response to thread/stop",
    );
  }
  if (response.error !== undefined) {
    return failCheck(
      CHECKS.releaseNotInterrupted,
      `error: ${JSON.stringify(response.error)}`,
    );
  }
  if (fabricated !== undefined) {
    return failCheck(
      CHECKS.releaseNotInterrupted,
      `release emitted ${fabricated.type}`,
    );
  }
  return passCheck(CHECKS.releaseNotInterrupted);
}

function findDuplicate(values: readonly string[]): string | undefined {
  const seen = new Set<string>();
  for (const v of values) {
    if (seen.has(v)) return v;
    seen.add(v);
  }
  return undefined;
}

async function runResumeScenarios(
  context: ScenarioContext,
  threadId: string,
): Promise<ConformanceCheckResult[]> {
  if (context.providerThreadId === undefined) {
    return [
      skipCheck(CHECKS.resumeIdentity, START_PREREQ_DETAIL),
      skipCheck(CHECKS.resumeIdUniqueness, START_PREREQ_DETAIL),
    ];
  }
  const { client, fixture } = context;
  const resumeReq = client.request(BRIDGE_REQUEST_METHODS.threadResume, {
    threadId,
    cwd: fixture.cwd,
    providerThreadId: context.providerThreadId,
    options: fixtureOptions(fixture),
    instructionMode: "append",
  });
  const resumeResp = await client.waitForResponse(resumeReq);
  if (resumeResp === null || resumeResp.error !== undefined) {
    const detail =
      resumeResp === null
        ? "thread/resume was not answered"
        : `thread/resume failed: ${JSON.stringify(resumeResp.error)}`;
    return [
      skipCheck(CHECKS.resumeIdentity, detail),
      skipCheck(CHECKS.resumeIdUniqueness, detail),
    ];
  }

  const parsed = threadIdentityResultSchema.safeParse(resumeResp.result);
  if (!parsed.success) {
    return [
      failCheck(
        CHECKS.resumeIdentity,
        formatIdentityProblem(parsed, resumeResp.result),
      ),
      skipCheck(
        CHECKS.resumeIdUniqueness,
        "prerequisite session/resume-identity failed",
      ),
    ];
  }

  context.providerThreadId = parsed.data.providerThreadId;
  const turnReq = client.request(BRIDGE_REQUEST_METHODS.turnStart, {
    threadId,
    providerThreadId: context.providerThreadId,
    input: fixture.promptInput,
    clientRequestId: nextConformanceClientRequestId(),
    options: fixtureOptions(fixture),
  });
  const secondDone = await client.waitFor(() => {
    const completions = eventsForThread(context, threadId).filter(
      (e) => e.type === "turn/completed",
    );
    return completions.length >= 2 ? completions[1] : undefined;
  });
  await client.waitForResponse(turnReq);

  if (secondDone === null) {
    return [
      passCheck(CHECKS.resumeIdentity),
      failCheck(
        CHECKS.resumeIdUniqueness,
        "the post-resume turn never settled",
      ),
    ];
  }

  const turnIds: string[] = [];
  const itemIds: string[] = [];
  for (const event of eventsForThread(context, threadId)) {
    if (event.type === "turn/started" && event.scope.kind === "turn") {
      turnIds.push(event.scope.turnId);
    } else if (event.type === "item/started") {
      itemIds.push(event.item.id);
    }
  }
  const dupTurn = findDuplicate(turnIds);
  const dupItem = findDuplicate(itemIds);
  if (dupTurn !== undefined || dupItem !== undefined) {
    return [
      passCheck(CHECKS.resumeIdentity),
      failCheck(
        CHECKS.resumeIdUniqueness,
        dupTurn !== undefined
          ? `turn id reused across resume: ${dupTurn}`
          : `item id reused across resume: ${String(dupItem)}`,
      ),
    ];
  }
  if (turnIds.length < 2) {
    return [
      passCheck(CHECKS.resumeIdentity),
      failCheck(
        CHECKS.resumeIdUniqueness,
        `expected two turns, saw ${turnIds.length}`,
      ),
    ];
  }
  return [
    passCheck(CHECKS.resumeIdentity),
    passCheck(CHECKS.resumeIdUniqueness),
  ];
}

async function runForkIdentityScenario(
  context: ScenarioContext,
  threadId: string,
): Promise<ConformanceCheckResult[]> {
  if (context.fork === "none") return [];
  if (context.providerThreadId === undefined) {
    return [skipCheck(CHECKS.forkIdentity, START_PREREQ_DETAIL)];
  }
  const { client, fixture } = context;
  const forkThreadId = `${threadId}_fork`;
  const forkReq = client.request(BRIDGE_REQUEST_METHODS.threadFork, {
    threadId: forkThreadId,
    cwd: fixture.cwd,
    sourceProviderThreadId: context.providerThreadId,
    options: fixtureOptions(fixture),
    instructionMode: "append",
  });
  const response = await client.waitForResponse(forkReq);
  if (response === null) {
    return [failCheck(CHECKS.forkIdentity, "thread/fork was not answered")];
  }
  if (response.error !== undefined) {
    return [
      failCheck(
        CHECKS.forkIdentity,
        `the handshake declares fork "${context.fork}", yet forking the lifecycle session at its tip failed: ${JSON.stringify(response.error)}`,
      ),
    ];
  }
  const parsed = threadIdentityResultSchema.safeParse(response.result);
  if (!parsed.success) {
    return [
      failCheck(
        CHECKS.forkIdentity,
        formatIdentityProblem(parsed, response.result),
      ),
    ];
  }
  const stopReq = client.request(BRIDGE_REQUEST_METHODS.threadStop, {
    threadId: forkThreadId,
    providerThreadId: parsed.data.providerThreadId,
    intent: "release",
    activeTurnId: null,
  });
  await client.waitForResponse(stopReq);
  return [passCheck(CHECKS.forkIdentity)];
}

async function runThreadsIndependentScenario(
  context: ScenarioContext,
  threadId: string,
): Promise<ConformanceCheckResult[]> {
  const { client, fixture } = context;
  if (fixture.interruptiblePromptInput === undefined) return [];
  if (context.providerThreadId === undefined) {
    return [skipCheck(CHECKS.threadsIndependent, START_PREREQ_DETAIL)];
  }

  const startedBefore = eventsForThread(context, threadId).filter(
    (e) => e.type === "turn/started",
  ).length;
  const holdReq = client.request(BRIDGE_REQUEST_METHODS.turnStart, {
    threadId,
    providerThreadId: context.providerThreadId,
    input: fixture.interruptiblePromptInput,
    clientRequestId: nextConformanceClientRequestId(),
    options: fixtureOptions(fixture),
  });
  const held = await client.waitFor(() => {
    const starts = eventsForThread(context, threadId).filter(
      (e) => e.type === "turn/started",
    );
    return starts.length > startedBefore ? starts[startedBefore] : undefined;
  });
  await client.waitForResponse(holdReq);
  if (held === null) {
    return [
      failCheck(
        CHECKS.threadsIndependent,
        "the interruptible prompt never opened a turn",
      ),
    ];
  }

  const otherThreadId = `${threadId}_other`;
  const startResp = await client.waitForResponse(
    client.request(BRIDGE_REQUEST_METHODS.threadStart, {
      threadId: otherThreadId,
      cwd: fixture.cwd,
      options: fixtureOptions(fixture),
      instructionMode: "append",
    }),
  );
  const startParsed = threadIdentityResultSchema.safeParse(startResp?.result);
  if (startResp === null || !startParsed.success) {
    return [
      failCheck(
        CHECKS.threadsIndependent,
        `the second thread did not start while the first held a turn: ${JSON.stringify(startResp?.error ?? startResp?.result)}`,
      ),
    ];
  }

  const otherTurnReq = client.request(BRIDGE_REQUEST_METHODS.turnStart, {
    threadId: otherThreadId,
    providerThreadId: startParsed.data.providerThreadId,
    input: fixture.promptInput,
    clientRequestId: nextConformanceClientRequestId(),
    options: fixtureOptions(fixture),
  });
  const otherDone = await client.waitFor(() =>
    eventsForThread(context, otherThreadId).find(
      (e) => e.type === "turn/completed",
    ),
  );
  await client.waitForResponse(otherTurnReq);
  await client.waitForResponse(
    client.request(BRIDGE_REQUEST_METHODS.threadStop, {
      threadId: otherThreadId,
      providerThreadId: startParsed.data.providerThreadId,
      intent: "release",
      activeTurnId: null,
    }),
  );

  if (otherDone === null) {
    return [
      failCheck(
        CHECKS.threadsIndependent,
        "the second thread's turn never completed while the first thread held a turn",
      ),
    ];
  }
  const heldTurnId = getThreadEventScopeTurnId(held.scope);
  const settledEarly = eventsForThread(context, threadId).some(
    (e) =>
      e.type === "turn/completed" &&
      getThreadEventScopeTurnId(e.scope) === heldTurnId,
  );
  if (settledEarly) {
    return [
      failCheck(
        CHECKS.threadsIndependent,
        "the held turn on the first thread settled while the second thread ran",
      ),
    ];
  }
  return [passCheck(CHECKS.threadsIndependent)];
}

function findOpenTurnStart(
  context: ScenarioContext,
  threadId: string,
): ThreadEvent | undefined {
  const events = eventsForThread(context, threadId);
  const completedTurnIds = new Set(
    events
      .filter((e) => e.type === "turn/completed")
      .map((e) => getThreadEventScopeTurnId(e.scope)),
  );
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i]!;
    if (
      e.type === "turn/started" &&
      !completedTurnIds.has(getThreadEventScopeTurnId(e.scope))
    ) {
      return e;
    }
  }
  return undefined;
}

async function runInterruptStopScenario(
  context: ScenarioContext,
  threadId: string,
): Promise<ConformanceCheckResult[]> {
  const { client, fixture } = context;
  if (fixture.interruptiblePromptInput === undefined) return [];
  if (context.providerThreadId === undefined) {
    return [skipCheck(CHECKS.interruptSettles, START_PREREQ_DETAIL)];
  }

  let openTurn = findOpenTurnStart(context, threadId);
  if (openTurn === undefined) {
    const startedBefore = eventsForThread(context, threadId).filter(
      (e) => e.type === "turn/started",
    ).length;
    const reqId = client.request(BRIDGE_REQUEST_METHODS.turnStart, {
      threadId,
      providerThreadId: context.providerThreadId,
      input: fixture.interruptiblePromptInput,
      clientRequestId: nextConformanceClientRequestId(),
      options: fixtureOptions(fixture),
    });
    openTurn =
      (await client.waitFor(() => {
        const starts = eventsForThread(context, threadId).filter(
          (e) => e.type === "turn/started",
        );
        return starts.length > startedBefore
          ? starts[startedBefore]
          : undefined;
      })) ?? undefined;
    await client.waitForResponse(reqId);
  }

  if (openTurn === undefined || openTurn.scope.kind !== "turn") {
    return [
      failCheck(
        CHECKS.interruptSettles,
        "the interruptible prompt never opened a turn",
      ),
    ];
  }

  const roomTurnId = openTurn.scope.turnId;
  const providerTurnId =
    context.resolveProviderTurnId(threadId, roomTurnId) ?? roomTurnId;
  const stopResp = await client.waitForResponse(
    client.request(BRIDGE_REQUEST_METHODS.threadStop, {
      threadId,
      providerThreadId: context.providerThreadId,
      intent: "interrupt",
      activeTurnId: providerTurnId,
    }),
  );
  if (stopResp === null) {
    return [failCheck(CHECKS.interruptSettles, "thread/stop was not answered")];
  }
  if (stopResp.error !== undefined) {
    return [
      failCheck(
        CHECKS.interruptSettles,
        `thread/stop failed: ${JSON.stringify(stopResp.error)}`,
      ),
    ];
  }

  const responseIndex = client.log.indexOf(stopResp);
  const completedIndex =
    client.events.find(
      (entry) =>
        entry.threadId === threadId &&
        entry.event.type === "turn/completed" &&
        getThreadEventScopeTurnId(entry.event.scope) === roomTurnId,
    )?.logIndex ?? -1;

  if (completedIndex === -1) {
    return [
      failCheck(
        CHECKS.interruptSettles,
        "the interrupted turn never reached turn/completed",
      ),
    ];
  }
  if (completedIndex > responseIndex) {
    return [
      failCheck(
        CHECKS.interruptSettles,
        "turn/completed arrived after the thread/stop response; the runtime had already detached the thread",
      ),
    ];
  }
  return [passCheck(CHECKS.interruptSettles)];
}

async function runArchivedResumeRecoveryScenario(
  context: ScenarioContext,
  threadId: string,
): Promise<ConformanceCheckResult[]> {
  const { client, fixture } = context;
  const providerThreadId = context.providerThreadId;
  if (providerThreadId === undefined) {
    return [skipCheck(CHECKS.archivedRecovery, START_PREREQ_DETAIL)];
  }

  const archiveResp = await client.waitForResponse(
    client.request(BRIDGE_REQUEST_METHODS.threadArchive, {
      threadId,
      providerThreadId,
    }),
  );
  if (archiveResp === null) {
    return [
      failCheck(CHECKS.archivedRecovery, "thread/archive was not answered"),
    ];
  }
  if (archiveResp.error !== undefined) return [];

  const resumeParams = {
    threadId,
    cwd: fixture.cwd,
    providerThreadId,
    options: fixtureOptions(fixture),
    instructionMode: "append",
  };
  const resumeResp = await client.waitForResponse(
    client.request(BRIDGE_REQUEST_METHODS.threadResume, resumeParams),
  );
  await client.waitForResponse(
    client.request(BRIDGE_REQUEST_METHODS.threadUnarchive, {
      threadId,
      providerThreadId,
    }),
  );

  if (resumeResp === null) {
    return [
      failCheck(
        CHECKS.archivedRecovery,
        "thread/resume of the archived session was not answered",
      ),
    ];
  }
  if (resumeResp.error === undefined) {
    const parsed = threadIdentityResultSchema.safeParse(resumeResp.result);
    if (!parsed.success) {
      return [
        failCheck(
          CHECKS.archivedRecovery,
          `the archived session was resumed with a result the runtime cannot adopt: ${formatIdentityProblem(parsed, resumeResp.result)}`,
        ),
      ];
    }
    context.providerThreadId = parsed.data.providerThreadId;
    return [];
  }

  const reResumeResp = await client.waitForResponse(
    client.request(BRIDGE_REQUEST_METHODS.threadResume, resumeParams),
  );

  const errData = bridgeErrorDataSchema.safeParse(resumeResp.error.data);
  const recoveryKind = errData.success
    ? errData.data.recovery?.kind
    : undefined;
  if (recoveryKind !== "sessionArchived") {
    const described =
      recoveryKind === undefined
        ? "no recovery hint"
        : `kind "${recoveryKind}"`;
    return [
      failCheck(
        CHECKS.archivedRecovery,
        `the rejection carried ${described}: ${JSON.stringify(resumeResp.error)}`,
      ),
    ];
  }

  if (reResumeResp === null) {
    return [
      failCheck(
        CHECKS.archivedRecovery,
        "the session did not come back: thread/resume after thread/unarchive was not answered",
      ),
    ];
  }
  if (reResumeResp.error !== undefined) {
    return [
      failCheck(
        CHECKS.archivedRecovery,
        `the session did not come back: thread/resume after thread/unarchive failed: ${JSON.stringify(reResumeResp.error)}`,
      ),
    ];
  }
  const reParsed = threadIdentityResultSchema.safeParse(reResumeResp.result);
  if (!reParsed.success) {
    return [
      failCheck(
        CHECKS.archivedRecovery,
        `the session did not come back: ${formatIdentityProblem(reParsed, reResumeResp.result)}`,
      ),
    ];
  }
  context.providerThreadId = reParsed.data.providerThreadId;
  return [passCheck(CHECKS.archivedRecovery)];
}

async function runZeroWorkTurnScenario(
  context: ScenarioContext,
  threadId: string,
): Promise<ConformanceCheckResult[]> {
  const { client, fixture } = context;
  if (fixture.zeroWorkPromptInput === undefined) return [];
  if (context.providerThreadId === undefined) {
    return [skipCheck(CHECKS.zeroWorkSettles, START_PREREQ_DETAIL)];
  }

  const completedBefore = eventsForThread(context, threadId).filter(
    (e) => e.type === "turn/completed",
  ).length;
  const reqId = client.request(BRIDGE_REQUEST_METHODS.turnStart, {
    threadId,
    providerThreadId: context.providerThreadId,
    input: fixture.zeroWorkPromptInput,
    clientRequestId: nextConformanceClientRequestId(),
    options: fixtureOptions(fixture),
  });
  const settled = await client.waitFor(() => {
    const completions = eventsForThread(context, threadId).filter(
      (e) => e.type === "turn/completed",
    );
    return completions.length > completedBefore
      ? completions[completedBefore]
      : undefined;
  });
  const response = await client.waitForResponse(reqId);

  if (response !== null && response.error !== undefined) {
    return [
      skipCheck(
        CHECKS.zeroWorkSettles,
        `the zero-work prompt was rejected: ${JSON.stringify(response.error)}`,
      ),
    ];
  }
  if (settled === null) {
    return [
      failCheck(
        CHECKS.zeroWorkSettles,
        "the accepted zero-work turn never emitted a terminal turn/completed",
      ),
    ];
  }
  return [passCheck(CHECKS.zeroWorkSettles)];
}

export async function runSessionLifecycleScenarios(
  context: ScenarioContext,
): Promise<ConformanceCheckResult[]> {
  const threadId = "thr_conformance_1";
  const results: ConformanceCheckResult[] = [];

  results.push(await runStartIdentityScenario(context, threadId));
  results.push(...(await runFirstTurnScenarios(context, threadId)));
  results.push(await runReleaseStopScenario(context, threadId));
  results.push(...(await runResumeScenarios(context, threadId)));
  results.push(...(await runForkIdentityScenario(context, threadId)));
  results.push(...(await runZeroWorkTurnScenario(context, threadId)));
  results.push(...(await runArchivedResumeRecoveryScenario(context, threadId)));
  results.push(...(await runThreadsIndependentScenario(context, threadId)));
  results.push(...(await runInterruptStopScenario(context, threadId)));

  if (context.providerThreadId !== undefined) {
    await context.client.waitForResponse(
      context.client.request(BRIDGE_REQUEST_METHODS.threadStop, {
        threadId,
        providerThreadId: context.providerThreadId,
        intent: "release",
        activeTurnId: null,
      }),
    );
  }
  return results;
}
