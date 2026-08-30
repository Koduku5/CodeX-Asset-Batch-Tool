import { lstat, open, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { fail } from './errors.mjs';
import { syncGalleryDirectory } from './persistence.mjs';
import { fileIdentity, sameFileIdentity, sameFileObject } from './publication-identity.mjs';

export const createLifecycleCandidateWriter = ({
  context,
  candidate,
  blobAbsolute,
  getState,
  persistState,
  captureOwnedPng,
  lifecycleFault
}) => {
  const isUnownedCandidate = (error) => [
    'GALLERY_IMAGE_CHANGED',
    'INVALID_GALLERY_IMAGE',
    'GALLERY_IMAGE_NOT_FOUND',
    'GALLERY_PATH_MISSING'
  ].includes(error?.code);
  const reserveCandidate = async (phase) => {
    const state = getState();
    const reservationToken = state.candidateReservationToken;
    let handle;
    try {
      if (reservationToken) {
        try {
          handle = await open(candidate.absolute, 'wx');
        } catch (error) {
          if (error?.code !== 'EEXIST') throw error;
          return false;
        }
        await handle.writeFile(reservationToken);
        await handle.sync();
        await syncGalleryDirectory(dirname(candidate.absolute));
        const before = await handle.stat({ bigint: true });
        const pathInfo = await lstat(candidate.absolute, { bigint: true });
        const after = await handle.stat({ bigint: true });
        if (!before.isFile() || !pathInfo.isFile() || pathInfo.isSymbolicLink()
          || !sameFileObject(fileIdentity(before), fileIdentity(pathInfo))
          || !sameFileObject(fileIdentity(before), fileIdentity(after))) {
          fail('GALLERY_DELETE_OUTPUT_CONFLICT', '输出候选保留令牌不属于当前 publication', {
            status: 409
          });
        }
      } else {
        try {
          handle = await open(candidate.absolute, 'wx');
        } catch (error) {
          if (error?.code !== 'EEXIST') throw error;
          fail('GALLERY_DELETE_OUTPUT_CONFLICT', '输出候选私有命名空间已被其他写入者占用', {
            status: 409
          });
        }
      }
      const identity = fileIdentity(await handle.stat({ bigint: true }));
      await lifecycleFault(state.phase === 'resetting'
        ? 'after_lifecycle_output_candidate_reset_reserve_unjournaled'
        : 'after_lifecycle_output_candidate_reserve_unjournaled');
      await persistState({
        ...state,
        phase,
        candidateIdentity: identity,
        candidateReservationToken: null,
        publishedIdentity: null
      });
      await lifecycleFault('after_lifecycle_output_candidate_reserve_journaled');
      return true;
    } finally {
      await handle?.close().catch(() => {});
    }
  };

  const finishCandidateWrite = async (nextPhase) => {
    const state = getState();
    let handle;
    try {
      handle = await open(candidate.absolute, 'r+');
      const before = fileIdentity(await handle.stat({ bigint: true }));
      if (!sameFileIdentity(before, state.candidateIdentity)) {
        return false;
      }
      await handle.truncate(0);
      await handle.writeFile(await readFile(blobAbsolute));
      await handle.sync();
      const after = fileIdentity(await handle.stat({ bigint: true }));
      if (!sameFileObject(before, after)) {
        return false;
      }
    } finally {
      await handle?.close().catch(() => {});
    }
    await syncGalleryDirectory(dirname(candidate.absolute));
    let prepared;
    try {
      prepared = await captureOwnedPng(context, candidate.relative, state.next.snapshot);
    } catch (error) {
      if (isUnownedCandidate(error)) return false;
      throw error;
    }
    if (!sameFileObject(prepared.identity, state.candidateIdentity)) {
      return false;
    }
    await lifecycleFault('after_lifecycle_output_candidate_write_unjournaled');
    await persistState({ ...state, phase: nextPhase, candidateIdentity: prepared.identity });
    await lifecycleFault('after_lifecycle_output_candidate_sync');
    return true;
  };

  return Object.freeze({ reserveCandidate, finishCandidateWrite });
};
