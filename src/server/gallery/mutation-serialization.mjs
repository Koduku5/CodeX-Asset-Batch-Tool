import {
  acquirePipelineLock,
  releasePipelineLock
} from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';

import { fail } from './errors.mjs';
import { galleryPaths } from './gallery-index.mjs';

export const createGalleryMutationSerializer = ({
  serialize,
  prepare,
  prepareMutationStorage,
  invalidateCache
}) => (
  id,
  operation,
  { invalidateOnError = false } = {}
) => serialize(id, async () => {
  const prepared = await prepare(id);
  await prepareMutationStorage(prepared);
  const lockPath = galleryPaths(prepared.projectRoot).mutationLock;
  let lock;
  try {
    lock = await acquirePipelineLock(lockPath, {
      kind: 'gallery_mutation',
      key: id,
      leaseMode: 'transient'
    }, { checkTransaction: false });
  } catch (error) {
    if (error?.code === 'PIPELINE_LOCKED') {
      fail('GALLERY_MUTATION_BUSY', '图库正由另一个进程更新，请稍后重试', { status: 409 });
    }
    throw error;
  }
  let operationError = null;
  try {
    return await operation(prepared);
  } catch (error) {
    operationError = error;
    if (invalidateOnError || [
      'PROJECT_ROOT_CHANGED',
      'PROJECT_ROOT_UNAVAILABLE',
      'PROJECT_ROOT_UNSAFE'
    ].includes(error?.code)) {
      invalidateCache(id);
    }
    throw error;
  } finally {
    try {
      await releasePipelineLock(lockPath, { token: lock.token });
    } catch (releaseError) {
      if (!operationError) throw releaseError;
      operationError.lockReleaseError = releaseError;
    }
  }
});
