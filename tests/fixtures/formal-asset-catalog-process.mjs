import process from 'node:process';

import { FormalAssetCatalog } from '../../src/server/formal-asset-catalog.mjs';

const input = JSON.parse(process.env.FORMAL_ASSET_CATALOG_PROCESS_INPUT ?? 'null');

if (input === null || typeof input !== 'object') {
  throw new TypeError('FORMAL_ASSET_CATALOG_PROCESS_INPUT is required');
}

const waitForMessage = (expectedType) => new Promise((resolve) => {
  const onMessage = (message) => {
    if (message?.type !== expectedType) return;
    process.off('message', onMessage);
    resolve(message);
  };
  process.on('message', onMessage);
});

const maybeFault = async (phase) => {
  if (phase === input.exitAt) process.exit(86);
  if (phase !== input.pauseAt) return;
  process.send?.({ type: 'paused', phase });
  await waitForMessage('continue');
};

const catalog = new FormalAssetCatalog(input.catalogRoot, { maybeFault });
process.send?.({ type: 'ready' });
await waitForMessage('start');

try {
  if (input.mode === 'read') {
    process.send?.({ type: 'reading' });
    const revisions = [];
    for (let index = 0; index < input.iterations; index += 1) {
      revisions.push(await catalog.readCurrent());
    }
    process.send?.({ type: 'result', ok: true, revisions });
  } else {
    const reference = await catalog.publish(
      input.candidate,
      input.expectedCurrentRef,
      input.operationId
    );
    process.send?.({ type: 'result', ok: true, reference });
  }
} catch (error) {
  process.send?.({
    type: 'result',
    ok: false,
    error: { code: error?.code ?? null, message: String(error?.message ?? error) }
  });
}
