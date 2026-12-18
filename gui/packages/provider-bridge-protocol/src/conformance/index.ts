import { createBridgeDeltaEventCollector } from "../testing/bridge-delta-assembly.js";
import { ConformanceClient } from "./client.js";
import {
  type ConformanceSessionFixture,
  runHandshakeScenario,
  runRpcHygieneScenarios,
  runSessionLifecycleScenarios,
} from "./scenarios.js";
import {
  type BridgeConformanceTransport,
  type ConformanceCheckResult,
  type ConformanceReport,
  reportPassed,
} from "./types.js";

export {
  checkRecordedCellReplay,
  RECORDED_CONFORMANCE_CELLS,
  type RecordedCellReplay,
  type RecordedConformanceCell,
} from "./recorded.js";
export {
  checkItemOpensBeforeDelta,
  checkPresentationIconsDeclared,
} from "./scenarios.js";
export { CONFORMANCE_ASSEMBLED_EVENT_METHOD } from "./types.js";

export type {
  BridgeConformanceTransport,
  ConformanceCheckResult,
  ConformanceReport,
  ConformanceSessionFixture,
};

export interface RunBridgeConformanceOptions {
  transport: BridgeConformanceTransport;
  session: ConformanceSessionFixture;
  providerId: string;
  timeoutMs?: number;
}

export async function runBridgeConformance(
  options: RunBridgeConformanceOptions,
): Promise<ConformanceReport> {
  const collector = createBridgeDeltaEventCollector(options.providerId);
  const client = new ConformanceClient(
    options.transport,
    options.timeoutMs ?? 5_000,
    collector,
  );

  const results: ConformanceCheckResult[] = [];
  results.push(...(await runRpcHygieneScenarios(client)));

  const handshake = await runHandshakeScenario(client);
  results.push(...handshake.results);

  results.push(
    ...(await runSessionLifecycleScenarios({
      client,
      fixture: options.session,
      resolveProviderTurnId: (threadId, roomTurnId) =>
        collector.assembler.getProviderTurnId(threadId, roomTurnId),
      fork: handshake.capabilities?.fork ?? "none",
    })),
  );

  await options.transport.close?.();
  return { results, passed: reportPassed(results) };
}

export function formatConformanceReport(report: ConformanceReport): string {
  return report.results
    .map((entry) => {
      const prefix = `${entry.status.padEnd(7)} ${entry.id}`;
      return entry.detail === "" ? prefix : `${prefix} — ${entry.detail}`;
    })
    .join("\n");
}
