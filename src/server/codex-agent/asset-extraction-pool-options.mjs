

export const poolOptions = ({
  concurrency, adaptiveState, signal, emitProgress, phase, recordRetry = null
}) => ({
  maxConcurrency: concurrency,
  initialConcurrency: adaptiveState.current,
  retryLimit: 3,
  signal,
  onConcurrencyChange: ({ concurrency: current, reason }) => {
    adaptiveState.current = current;
    emitProgress(reason === 'recovery'
      ? `${phase}连续成功，恢复为 ${current} 路并发`
      : `${phase}${reason === 'runtime-startup' ? '遇到 Codex 临时启动故障' : '遇到速率限制'}，自动降为 ${current} 路并发`);
  },
  onRetry: (event) => {
    recordRetry?.(event);
    emitProgress(`${phase}${event.reason === 'runtime-startup'
      ? 'Codex 临时启动故障自动重试'
      : '网络或限流重试'}（${event.attempt}/3）`);
  }
});
