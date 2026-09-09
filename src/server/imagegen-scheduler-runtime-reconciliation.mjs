export const reconcileSchedulerRuntime = async (scheduler, account) => {
  const snapshot = await scheduler.inspect();
  if (snapshot.runtimeGeneration === account.runtimeGeneration || snapshot.pendingRuntimeGeneration !== null) return scheduler;
  await scheduler.switchRuntimeGeneration({
    operationId: `runtime-switch:${snapshot.runtimeGeneration}:${account.runtimeGeneration}`,
    expectedRuntimeGeneration: snapshot.runtimeGeneration,
    nextRuntimeGeneration: account.runtimeGeneration
  });
  return scheduler;
};

