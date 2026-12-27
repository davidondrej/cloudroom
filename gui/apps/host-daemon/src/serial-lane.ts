export function runInSerialLane<TResult>(
  laneMap: Map<string, Promise<void>>,
  laneKey: string,
  task: () => TResult | PromiseLike<TResult>,
): Promise<TResult> {
  const prior = laneMap.get(laneKey) ?? Promise.resolve();
  const execution = prior.then(task, task);
  const settled = execution.then(
    () => undefined,
    () => undefined,
  );
  laneMap.set(laneKey, settled);
  void settled.finally(() => {
    if (laneMap.get(laneKey) === settled) {
      laneMap.delete(laneKey);
    }
  });
  return execution;
}
