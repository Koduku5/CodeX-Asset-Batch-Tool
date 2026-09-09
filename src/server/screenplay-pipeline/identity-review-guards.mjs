import { fail } from './contracts.mjs';
import { IdentitySealStore } from './identity-seal-store.mjs';
import { readProductionContent } from '../production-workbench-storage.mjs';

export const duplicateReviewNames = (assets) => {
  const byName = new Map();
  for (const asset of assets) {
    // Match the queue builder's per-category, trimmed-name boundary. A collision
    // requests review; it is never evidence that two subjects are identical.
    const key = JSON.stringify([asset.category, asset.assetName.trim()]);
    const group = byName.get(key) ?? [];
    group.push(asset);
    byName.set(key, group);
  }
  return new Map([...byName.values()].filter(group => group.length > 1)
    .flatMap(group => group.map(asset => [asset.draftAssetId, group])));
};

export const assertDistinctReviewNames = (assets) => {
  const duplicates = duplicateReviewNames(assets);
  if (!duplicates.size) return;
  const names = [...new Set([...duplicates.values()].map(group => group[0].assetName.trim()))];
  fail('IDENTITY_REVIEW_DUPLICATE_NAME',
    `同类别存在同名造型：${names.slice(0, 5).join('、')}。请合并同一造型，或为有原文依据的不同对象和造型补充名称。`);
};

export const assertReviewIsMutable = async (projectRoot, document) => {
  if (await new IdentitySealStore(projectRoot).readCurrent() !== null) {
    fail('IDENTITY_REVIEW_ALREADY_SEALED', '正式视觉资产身份已经封存，draft 不得继续修改');
  }
  const content = await readProductionContent(projectRoot);
  if (content?.authority === `screenplay:${document.sourceFingerprint}`
    && (content.job?.status === 'running' || content.job?.outcomeUnknown
      || ['publishing', 'failed'].includes(content.lock?.state))) {
    fail('PRODUCTION_CONTENT_BUSY', '制作内容正在生成或等待原任务核对，结束后可继续修改资产关系');
  }
};
