import { recordImageGenerationStarted } from '../../engine/scripts/lib/image-generation-started.mjs';

export const requireQueueItemKey = (result, label) => {
  if (result.done === true) return result;
  if (typeof result.queueItemKey !== 'string' || !result.queueItemKey.trim()) {
    throw new Error(`${label} pooled worker did not return its durable queue item key`);
  }
  return result;
};

export const claimAndRecordImageGenerationStart = async ({ claim, label, cacheDir, lane }) => {
  const claimed = requireQueueItemKey(await claim(), label);
  if (claimed.done !== true) {
    await recordImageGenerationStarted({ cacheDir: await cacheDir(), lane, backend: 'builtin' });
  }
  return claimed;
};
