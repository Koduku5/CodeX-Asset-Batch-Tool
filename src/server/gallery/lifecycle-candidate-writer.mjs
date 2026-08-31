import { lstat } from 'node:fs/promises';
import { basename, dirname } from 'node:path';

import { fail } from './errors.mjs';
import {
  replacePrivateFileContentsExact,
  reservePrivateFileNoReplace
} from './exclusive-move.mjs';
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
    let identity;
    try {
      identity = await reservePrivateFileNoReplace(
        dirname(candidate.absolute),
        basename(candidate.absolute),
        { root: context.projectRoot }
      );
    } catch (error) {
      if (error?.code === 'EEXIST' && reservationToken) return false;
      if ([
        'EEXIST', 'ENOENT', 'ESAFEPATH', 'ESOURCECHANGED',
        'ETARGETCHANGED', 'EACCES', 'EBUSY', 'EPERM', 'ENOTSUP'
      ].includes(error?.code)) {
        fail('GALLERY_DELETE_OUTPUT_CONFLICT', '输出候选私有命名空间无法按项目根精确保留', {
          status: 409,
          cause: error
        });
      }
      throw error;
    }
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
  };

  const finishCandidateWrite = async (nextPhase) => {
    const state = getState();
    let sourceInfo;
    try {
      sourceInfo = await lstat(blobAbsolute, { bigint: true });
      if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink()) return false;
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      throw error;
    }
    let writtenIdentity;
    try {
      writtenIdentity = await replacePrivateFileContentsExact({
        root: context.projectRoot,
        parentPath: dirname(candidate.absolute),
        entryName: basename(candidate.absolute),
        expectedParentIdentity: null,
        expectedIdentity: state.candidateIdentity,
        sourcePath: blobAbsolute,
        expectedSourceIdentity: fileIdentity(sourceInfo)
      });
    } catch (error) {
      if (['ENOENT', 'ESOURCECHANGED'].includes(error?.code)) return false;
      if ([
        'ESAFEPATH', 'ETARGETCHANGED', 'EACCES', 'EBUSY', 'EPERM', 'ENOTSUP'
      ].includes(error?.code)) {
        fail('GALLERY_DELETE_OUTPUT_CONFLICT', '输出候选无法按项目根和精确身份写入', {
          status: 409,
          cause: error
        });
      }
      throw error;
    }
    if (!sameFileObject(state.candidateIdentity, writtenIdentity)) {
      return false;
    }
    let prepared;
    try {
      prepared = await captureOwnedPng(context, candidate.relative, state.next.snapshot);
    } catch (error) {
      if (isUnownedCandidate(error)) return false;
      throw error;
    }
    if (!sameFileIdentity(prepared.identity, writtenIdentity)) {
      return false;
    }
    await lifecycleFault('after_lifecycle_output_candidate_write_unjournaled');
    await persistState({ ...state, phase: nextPhase, candidateIdentity: prepared.identity });
    await lifecycleFault('after_lifecycle_output_candidate_sync');
    return true;
  };

  return Object.freeze({ reserveCandidate, finishCandidateWrite });
};
