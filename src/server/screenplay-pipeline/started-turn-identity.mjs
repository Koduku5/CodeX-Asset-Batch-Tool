const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export const createStartedTurnIdentityResolver = ({ resolveTurnId, withAppServerClient }) => {
  const resolveStartedTurnId = resolveTurnId ?? (async ({ threadId }) => {
    if (withAppServerClient === null) {
      const error = new Error('Codex SDK 不公开 turnId，且 App Server 无法提供真实 turn identity');
      error.code = 'CODEX_TURN_IDENTITY_UNAVAILABLE';
      throw error;
    }
    return withAppServerClient(async (client) => {
      let lastError = null;
      for (let attempt = 0; attempt < 200; attempt += 1) {
        try {
          const reading = await client.readThread(threadId, { includeTurns: true });
          if (reading?.thread?.id !== threadId) {
            throw new Error('App Server 返回了其他 Codex thread');
          }
          const turns = Array.isArray(reading.thread.turns) ? reading.thread.turns : [];
          if (turns.length > 1) {
            const error = new Error('新建 Codex thread 出现多个 turn，无法确定本次真实 identity');
            error.code = 'CODEX_TURN_IDENTITY_CONFLICT';
            throw error;
          }
          const turnId = turns[0]?.id;
          if (typeof turnId === 'string' && turnId) return turnId;
        } catch (error) {
          if (error?.code === 'CODEX_TURN_IDENTITY_CONFLICT') throw error;
          lastError = error;
        }
        await wait(25);
      }
      const error = new Error('App Server 未能证明 Codex SDK 已启动 turn 的真实 identity', {
        cause: lastError
      });
      error.code = 'CODEX_TURN_IDENTITY_UNAVAILABLE';
      throw error;
    });
  });

  return { resolveStartedTurnId };
};
