import { lstat, open, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { fail } from './errors.mjs';
import { syncGalleryDirectory } from './persistence.mjs';
import { fileIdentity, sameFileObject } from './publication-identity.mjs';

export const createLifecycleCandidateWriter = ({
  context,
  candidate,
  blobAbsolute,
  getState,
  persistState,
  captureOwnedPng,
  lifecycleFault
}) => {
  const reserveCandidate = async (phase) => {
    const state = getState();
    const reservationToken = state.candidateReservationToken;
    let handle;
    try {
      if (reservationToken) {
        try {
          await writeFile(candidate.absolute, reservationToken, { flag: 'wx' });
          await syncGalleryDirectory(dirname(candidate.absolute));
        } catch (error) {
          if (error?.code !== 'EEXIST') throw error;
        }
        handle = await open(candidate.absolute, 'r+');
        const before = await handle.stat();
        const pathInfo = await lstat(candidate.absolute);
        const retainedToken = await handle.readFile('utf8');
        const after = await handle.stat();
        if (!before.isFile() || !pathInfo.isFile() || pathInfo.isSymbolicLink()
          || !sameFileObject(fileIdentity(before), fileIdentity(pathInfo))
          || !sameFileObject(fileIdentity(before), fileIdentity(after))
          || retainedToken !== reservationToken) {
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
      const identity = fileIdentity(await handle.stat());
      await lifecycleFault(state.phase === 'resetting'
        ? 'after_lifecycle_output_candidate_reset_reserve_unjournaled'
        : 'after_lifecycle_output_candidate_reserve_unjournaled');
      await persistState({
        ...state,
        phase,
        candidateIdentity: identity,
        publishedIdentity: null
      });
    } finally {
      await handle?.close().catch(() => {});
    }
  };

  const finishCandidateWrite = async (nextPhase) => {
    const state = getState();
    let handle;
    try {
      handle = await open(candidate.absolute, 'r+');
      const before = fileIdentity(await handle.stat());
      if (!sameFileObject(before, state.candidateIdentity)) {
        fail('GALLERY_DELETE_OUTPUT_CONFLICT', '输出候选写入身份不再属于当前 publication', {
          status: 409
        });
      }
      await handle.truncate(0);
      await handle.writeFile(await readFile(blobAbsolute));
      await handle.sync();
      const after = fileIdentity(await handle.stat());
      if (!sameFileObject(before, after)) {
        fail('GALLERY_DELETE_OUTPUT_CONFLICT', '输出候选写入期间身份发生变化', { status: 409 });
      }
    } finally {
      await handle?.close().catch(() => {});
    }
    await syncGalleryDirectory(dirname(candidate.absolute));
    const prepared = await captureOwnedPng(context, candidate.relative, state.next.snapshot);
    if (!sameFileObject(prepared.identity, state.candidateIdentity)) {
      fail('GALLERY_DELETE_OUTPUT_CONFLICT', '输出候选同步后身份发生变化', { status: 409 });
    }
    await lifecycleFault('after_lifecycle_output_candidate_write_unjournaled');
    await persistState({ ...state, phase: nextPhase, candidateIdentity: prepared.identity });
    await lifecycleFault('after_lifecycle_output_candidate_sync');
  };

  return Object.freeze({ reserveCandidate, finishCandidateWrite });
};
