import { getImageRevisionPaths } from '../../../engine/scripts/lib/image-revision/paths.mjs';
import { validateImageRevisionQueue } from '../../../engine/scripts/lib/image-revision/queue-contracts.mjs';

import { fail } from './errors.mjs';
import { readSafeJson } from './path-safety.mjs';

export const readDerivedGroupOrder = async (projectRoot) => {
  let queue;
  try {
    const raw = await readSafeJson(
      projectRoot,
      getImageRevisionPaths(projectRoot).queuePath,
      { optional: true }
    );
    if (raw === null) return new Map();
    queue = validateImageRevisionQueue(raw);
  } catch (cause) {
    fail('GALLERY_DERIVED_ORDER_UNAVAILABLE', '无法读取衍生图片组的持久任务顺序', {
      status: 503,
      cause
    });
  }
  return new Map(queue.items.map((item, index) => [item.imageId, index + 1]));
};
