import { writeJsonAtomic } from '../pipeline_runtime.mjs';
import { withImagegenPoolTransaction } from '../imagegen-pool-transaction.mjs';
import { getImageRevisionPaths } from './paths.mjs';
import { assertQueuedRevisionInputsCurrent, readImageRevisionQueue } from './queue-store.mjs';
import { validateImageRevisionQueue } from './queue-contracts.mjs';
import { assertDerivationQueueMatches, withDerivationBatches } from './derivation-batch-store.mjs';

// Only a persisted demand can authorize an append. Ordinary immutable batches
// retain appendImageRevisionQueueItems' existing exact replay contract.
export const submitFrozenDerivationItem = ({ root, batchId, itemId }) => withDerivationBatches(root, async (store) => {
  const batch = store.batches.find((item) => item.batchId === batchId);
  const frozen = batch?.items.find((item) => item.itemId === itemId)?.frozen;
  if (!frozen) throw new Error('尚未冻结的衍生需求不能提交');
  if (batch.state !== 'running') return { submitted: false };
  const paths = getImageRevisionPaths(root);
  return withImagegenPoolTransaction({ lockPath: paths.queueMutationLockPath,
    lock: { kind: 'image_revision_queue_mutation', key: batchId, leaseMode: 'transient' },
    operation: async () => {
      const queue = await readImageRevisionQueue(paths);
      assertDerivationQueueMatches(store, queue);
      if (queue.items.some((item) => item.imageId === frozen.imageId)) return { submitted: true, reused: true };
      await assertQueuedRevisionInputsCurrent(paths, frozen);
      await writeJsonAtomic(paths.queuePath, validateImageRevisionQueue({ ...queue,
        updatedAt: new Date().toISOString(), items: [...queue.items, frozen] }));
      return { submitted: true, reused: false };
    }
  });
});
