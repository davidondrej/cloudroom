import { isCloudroomLowMemoryMode } from "./low-memory-mode.js";

const DEFAULT_PROVIDER_MAINTENANCE_CONCURRENCY = 3;
const LOW_MEMORY_PROVIDER_MAINTENANCE_CONCURRENCY = 1;

/** Fork: low-memory mode caps maintenance at 1 even where upstream exports a bare 3. */
export function providerMaintenanceConcurrency(): number {
  return isCloudroomLowMemoryMode()
    ? LOW_MEMORY_PROVIDER_MAINTENANCE_CONCURRENCY
    : DEFAULT_PROVIDER_MAINTENANCE_CONCURRENCY;
}

export async function mapProviderMaintenanceRequests<TValue, TResult>(
  values: readonly TValue[],
  request: (value: TValue) => Promise<TResult>,
): Promise<TResult[]> {
  const results = new Array<TResult>(values.length);
  const remaining = values.entries();
  const concurrency = isCloudroomLowMemoryMode()
    ? LOW_MEMORY_PROVIDER_MAINTENANCE_CONCURRENCY
    : DEFAULT_PROVIDER_MAINTENANCE_CONCURRENCY;
  const workerCount = Math.min(concurrency, values.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      for (const [index, value] of remaining) {
        results[index] = await request(value);
      }
    }),
  );

  return results;
}
