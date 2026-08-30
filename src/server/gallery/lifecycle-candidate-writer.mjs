import { open, readFile } from 'node:fs/promises';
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
  assertSafePath,
  captureOwnedPng,
  lifecycleFault
}) => {
  const reserveCandidate = async (phase) => {
    const state = getState();
    let handle;
    try {
      try {
        handle = await open(candidate.absolute, 'wx');
      } catch (error) {
        if (error?.code !== 'EEXIST' || state.phase !== 'preparing') throw error;
        await assertSafePath(context.projectRoot, candidate.absolute, { type: 'file' });
        handle = await open(candidate.absolute, 'r+');
      }
      const identity = fileIdentity(await handle.stat());
      await lifecycleFault('after_lifecycle_output_candidate_reserve_unjournaled');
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

export const createLifecycleCopyWriter = ({
  context,
  candidate,
  output,
  getState,
  persistState,
  captureOwnedPng,
  lifecycleFault
}) => {
  const reserveCopyTarget = async () => {
    const state = getState();
    let handle;
    try {
      handle = await open(output.absolute, 'wx');
      const identity = fileIdentity(await handle.stat());
      await syncGalleryDirectory(dirname(output.absolute));
      await persistState({ ...state, phase: 'copying', publishedIdentity: identity });
    } finally {
      await handle?.close().catch(() => {});
    }
    await lifecycleFault('after_lifecycle_output_namespace_unjournaled');
  };

  const finishCopyTarget = async () => {
    const state = getState();
    let handle;
    try {
      handle = await open(output.absolute, 'r+');
      const before = fileIdentity(await handle.stat());
      if (!sameFileObject(before, state.publishedIdentity)) {
        fail('GALLERY_DELETE_OUTPUT_CONFLICT', 'copy 输出 reservation 身份发生变化', { status: 409 });
      }
      await handle.truncate(0);
      await handle.writeFile(await readFile(candidate.absolute));
      await handle.sync();
      const after = fileIdentity(await handle.stat());
      if (!sameFileObject(before, after)) {
        fail('GALLERY_DELETE_OUTPUT_CONFLICT', 'copy 输出写入期间文件对象发生变化', { status: 409 });
      }
    } finally {
      await handle?.close().catch(() => {});
    }
    await syncGalleryDirectory(dirname(output.absolute));
    const installed = await captureOwnedPng(context, output.relative, state.next.snapshot);
    if (!sameFileObject(installed.identity, state.publishedIdentity)) {
      fail('GALLERY_DELETE_OUTPUT_CONFLICT', 'copy 输出同步后身份发生变化', { status: 409 });
    }
    await persistState({ ...state, phase: 'installed', publishedIdentity: installed.identity });
    await lifecycleFault('after_lifecycle_output_namespace');
  };

  return Object.freeze({ reserveCopyTarget, finishCopyTarget });
};
