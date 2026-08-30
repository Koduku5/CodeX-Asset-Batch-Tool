import { lstat } from 'node:fs/promises';
import { dirname, relative } from 'node:path';

import { installExclusivePublication } from '../../../engine/scripts/lib/exclusive-publication.mjs';
import { fail } from './errors.mjs';
import { moveFileNoReplace } from './exclusive-move.mjs';
import { assertSafePath } from './path-safety.mjs';
import { syncGalleryDirectory } from './persistence.mjs';
import {
  preparedIdentitySurvivesHardLink,
  sameFileAcrossPublicationRename,
  sameFileIdentity
} from './publication-identity.mjs';
import { beginLifecycleRetraction } from './lifecycle-publication-retraction.mjs';

export const advanceLifecycleOutputInstallation = async ({
  state: initialState,
  context,
  output,
  candidate,
  retractionPaths,
  persistState,
  resetDetachedCandidate,
  captureOwnedPng,
  captureOptionalPng,
  removeOwnedPng,
  fileIdentity,
  pngSnapshotsMatch,
  assertRootIdentityUnchanged,
  lifecycleFault
}) => {
  let state = initialState;
  const replay = () => ({ state, shouldReplay: true });
  const isUnownedPng = (error) => [
    'GALLERY_IMAGE_CHANGED',
    'INVALID_GALLERY_IMAGE',
    'GALLERY_IMAGE_NOT_FOUND',
    'GALLERY_PATH_MISSING'
  ].includes(error?.code);
  const abandonExternalTarget = async ({ releaseCandidate = false } = {}) => {
    state = await persistState({
      ...state,
      phase: 'abandoning',
      publishedIdentity: null,
      ...(releaseCandidate ? { candidateIdentity: null } : {})
    });
    return replay();
  };
  const cancelDetachedCandidate = async () => {
    await resetDetachedCandidate();
    return replay();
  };

  if (state.phase === 'detached') {
    if (state.publicationMode === 'move') {
      let movedCandidate;
      let movedTarget;
      try {
        movedCandidate = await captureOptionalPng(candidate.relative, state.next.snapshot);
      } catch (error) {
        if (isUnownedPng(error)) return cancelDetachedCandidate();
        throw error;
      }
      try {
        movedTarget = await captureOptionalPng(output.relative, state.next.snapshot);
      } catch (error) {
        if (isUnownedPng(error)) return abandonExternalTarget();
        throw error;
      }
      if (!movedCandidate && movedTarget) {
        if (!sameFileAcrossPublicationRename(
          state.candidateIdentity,
          movedTarget.identity
        )) {
          return abandonExternalTarget();
        }
        state = await persistState({
          ...state,
          phase: 'retired',
          publishedIdentity: movedTarget.identity
        });
      } else if (!movedCandidate && !movedTarget) {
        await resetDetachedCandidate();
        return replay();
      }
    }
  }
  if (state.phase === 'detached') {
    let prepared;
    try {
      prepared = await captureOwnedPng(context, candidate.relative, state.next.snapshot);
    } catch (error) {
      if (isUnownedPng(error)) return cancelDetachedCandidate();
      throw error;
    }
    if (!sameFileIdentity(prepared.identity, state.candidateIdentity)
      && !preparedIdentitySurvivesHardLink(state.candidateIdentity, prepared.identity)) {
      return cancelDetachedCandidate();
    }
    let unjournaledTarget;
    try {
      unjournaledTarget = await captureOptionalPng(output.relative, state.next.snapshot);
    } catch (error) {
      if (isUnownedPng(error)) return abandonExternalTarget();
      throw error;
    }
    if (unjournaledTarget) {
      if (state.publicationMode !== 'link'
        || !preparedIdentitySurvivesHardLink(prepared.identity, unjournaledTarget.identity)) {
        return abandonExternalTarget();
      }
      state = await persistState({
        ...state,
        phase: 'installed',
        candidateIdentity: prepared.identity,
        publishedIdentity: unjournaledTarget.identity
      });
    } else {
      await lifecycleFault('before_lifecycle_output_namespace_move');
      let sourceAtPublication;
      try {
        sourceAtPublication = await captureOwnedPng(
          context, candidate.relative, state.next.snapshot
        );
      } catch (ownershipError) {
        if (isUnownedPng(ownershipError)) return cancelDetachedCandidate();
        fail('GALLERY_DELETE_OUTPUT_CONFLICT', '输出候选在发布前失去原事务所有权', {
          status: 409,
          cause: ownershipError
        });
      }
      if (!sameFileIdentity(sourceAtPublication.identity, prepared.identity)) {
        return cancelDetachedCandidate();
      }
      if (state.publicationMode === 'move') {
        state = await persistState({ ...state, phase: 'installing', publishedIdentity: null });
      }
      try {
        await installExclusivePublication({
        root: context.projectRoot,
        sourcePath: candidate.absolute,
        targetPath: output.absolute,
        preparedIdentity: prepared.identity,
        expected: state.next.snapshot,
        assertSafePath: (root, path, { targetMayBeMissing }) => assertSafePath(
          root, path, { type: targetMayBeMissing ? null : 'file', mayBeMissing: targetMayBeMissing }
        ),
        readSnapshot: async (path) => (
          await captureOwnedPng(context, relative(context.projectRoot, path).replaceAll('\\', '/'))
        ).snapshot,
        snapshotsMatch: pngSnapshotsMatch,
        fileIdentity,
        sameFileIdentity,
        sameFileAcrossPublicationRename,
        preparedIdentitySurvivesHardLink,
        moveFileNoReplace,
        lstat: (path) => lstat(path, { bigint: true }),
        unlinkSourceAnchored: async ({ sourcePath, expectedIdentity, syncDirectory }) => {
          await removeOwnedPng(
            context,
            relative(context.projectRoot, sourcePath).replaceAll('\\', '/'),
            state.next.snapshot,
            expectedIdentity
          );
          await syncDirectory(dirname(sourcePath));
        },
        syncDirectory: syncGalleryDirectory,
        conflict: (message) => {
          const error = new Error(message);
          error.code = 'GALLERY_DELETE_OUTPUT_CONFLICT';
          return error;
        },
        faultPayload: (payload) => payload,
        publicationMode: state.publicationMode,
        maybeFault: async (stage, payload) => {
          if (stage === 'after_source_identity_capture_before_namespace_install') {
            await lifecycleFault('before_lifecycle_output_candidate_exact_install');
          } else if (stage === 'after_namespace_install_before_target_identity_capture') {
            await lifecycleFault(
              'after_lifecycle_output_namespace_install_before_target_identity_capture'
            );
          } else if (stage === 'after_target_identity_capture_before_source_validation') {
            state = await persistState({
              ...state,
              phase: 'installing',
              candidateIdentity: payload.sourceIdentity,
              publishedIdentity: payload.targetIdentity
            });
            await lifecycleFault('after_lifecycle_output_target_identity_journaled');
          } else if (stage === 'after_link_identity') {
            state = await persistState({
              ...state,
              phase: 'installed',
              candidateIdentity: payload.sourceIdentity,
              publishedIdentity: payload.targetIdentity
            });
            await lifecycleFault('after_lifecycle_output_namespace');
          } else if (stage === 'after_candidate_unlink') {
            state = await persistState({
              ...state,
              phase: 'retired',
              publishedIdentity: payload.targetIdentity
            });
            await lifecycleFault('after_lifecycle_output_candidate_retire');
          } else if (stage === 'after_published_hash') {
            state = await persistState({
              ...state,
              phase: 'published',
              publishedIdentity: payload.targetIdentity
            });
            await lifecycleFault('after_lifecycle_output_hash');
          }
        },
        retractPublishedTarget: async ({ targetIdentity, sourceMismatch }) => {
          if (!['detached', 'installing'].includes(state.phase)) return;
          state = await beginLifecycleRetraction({
            state,
            kind: 'output',
            targetPath: output.relative,
            retractPath: retractionPaths.output.relative,
            sourcePath: sourceMismatch ? output.relative : candidate.relative,
            targetIdentity,
            disposition: sourceMismatch ? 'restore' : 'delete',
            completionPhase: sourceMismatch ? 'abandoning' : 'detached',
            context,
            persistState,
            removeOwnedPng,
            assertRootIdentityUnchanged,
            lifecycleFault
          });
        }
        });
      } catch (error) {
        if (error?.publicationSourceChanged === true) return cancelDetachedCandidate();
        throw error;
      }
    }
    await lifecycleFault('after_lifecycle_output_publish');
  }
  if (state.phase === 'installing') {
    if (state.publishedIdentity === null && state.publicationMode === 'move') {
      let candidateBeforeIdentity;
      let targetBeforeIdentity;
      try {
        candidateBeforeIdentity = await captureOptionalPng(
          candidate.relative, state.next.snapshot
        );
      } catch (error) {
        if (isUnownedPng(error)) return cancelDetachedCandidate();
        throw error;
      }
      try {
        targetBeforeIdentity = await captureOptionalPng(output.relative, state.next.snapshot);
      } catch (error) {
        if (isUnownedPng(error)) return abandonExternalTarget();
        throw error;
      }
      if (candidateBeforeIdentity && !targetBeforeIdentity) {
        state = await persistState({ ...state, phase: 'detached' });
        return replay();
      }
      if (candidateBeforeIdentity || !targetBeforeIdentity) {
        if (!candidateBeforeIdentity && !targetBeforeIdentity) {
          await resetDetachedCandidate();
          return replay();
        }
        fail('GALLERY_DELETE_OUTPUT_CONFLICT', '安装窗口无法证明移动候选的精确身份', {
          status: 409
        });
      }
      if (!sameFileAcrossPublicationRename(
        state.candidateIdentity,
        targetBeforeIdentity.identity
      )) {
        return abandonExternalTarget();
      }
      state = await persistState({
        ...state,
        phase: 'retired',
        publishedIdentity: targetBeforeIdentity.identity
      });
    }
  }
  if (state.phase === 'installing') {
    let installed;
    try {
      installed = await captureOwnedPng(context, output.relative, state.next.snapshot);
    } catch (error) {
      if (isUnownedPng(error)) return abandonExternalTarget();
      throw error;
    }
    if (!sameFileIdentity(installed.identity, state.publishedIdentity)) {
      return abandonExternalTarget();
    }
    let prepared;
    try {
      prepared = await captureOptionalPng(candidate.relative, state.next.snapshot);
    } catch (error) {
      if (isUnownedPng(error)) {
        return abandonExternalTarget({ releaseCandidate: true });
      }
      throw error;
    }
    if (!prepared && state.publicationMode === 'move') {
      if (!sameFileAcrossPublicationRename(state.candidateIdentity, installed.identity)) {
        return abandonExternalTarget();
      }
      state = await persistState({ ...state, phase: 'retired' });
    } else if (!prepared) {
      await removeOwnedPng(
        context, output.relative, state.next.snapshot, state.publishedIdentity
      );
      await resetDetachedCandidate();
      return replay();
    }
    if (prepared) {
      const sourceRetained = state.publicationMode === 'link'
        ? preparedIdentitySurvivesHardLink(state.candidateIdentity, prepared.identity)
        : sameFileIdentity(prepared.identity, state.candidateIdentity);
      if (!sourceRetained) {
        fail('GALLERY_DELETE_OUTPUT_CONFLICT', '安装中的候选 source 身份发生变化', {
          status: 409
        });
      }
      state = await persistState({ ...state, phase: 'installed' });
    }
  }
  if (state.phase === 'installed') {
    let installed;
    try {
      installed = await captureOptionalPng(output.relative, state.next.snapshot);
    } catch (error) {
      if (isUnownedPng(error)) return abandonExternalTarget();
      throw error;
    }
    let prepared;
    try {
      prepared = await captureOptionalPng(candidate.relative, state.next.snapshot);
    } catch (error) {
      if (isUnownedPng(error)) return abandonExternalTarget({ releaseCandidate: true });
      throw error;
    }
    if (!installed) {
      if (prepared) {
        state = await persistState({
          ...state,
          phase: 'detached',
          candidateIdentity: prepared.identity,
          publishedIdentity: null
        });
      } else {
        await resetDetachedCandidate();
      }
      return replay();
    }
    if (!sameFileIdentity(installed.identity, state.publishedIdentity)
      && !preparedIdentitySurvivesHardLink(state.publishedIdentity, installed.identity)) {
      return abandonExternalTarget();
    }
    if (prepared) {
      if (!sameFileIdentity(prepared.identity, state.candidateIdentity)
        && !preparedIdentitySurvivesHardLink(state.candidateIdentity, prepared.identity)) {
        fail('GALLERY_DELETE_OUTPUT_CONFLICT', '已安装输出的候选身份发生变化', { status: 409 });
      }
      await removeOwnedPng(
        context,
        candidate.relative,
        state.next.snapshot,
        state.candidateIdentity
      );
    }
    const retired = await captureOwnedPng(context, output.relative, state.next.snapshot);
    if (!sameFileIdentity(installed.identity, retired.identity)
      && !preparedIdentitySurvivesHardLink(installed.identity, retired.identity)) {
      fail('GALLERY_DELETE_OUTPUT_CONFLICT', '输出候选退休时失去 publication 所有权', {
        status: 409
      });
    }
    state = await persistState({
      ...state,
      phase: 'retired',
      publishedIdentity: retired.identity
    });
    if (state.publicationMode === 'copy') {
      await lifecycleFault('after_lifecycle_output_candidate_retire');
    }
  }
  if (state.phase === 'retired') {
    let retired;
    try {
      retired = await captureOptionalPng(output.relative, state.next.snapshot);
    } catch (error) {
      if (isUnownedPng(error)) return abandonExternalTarget({ releaseCandidate: true });
      throw error;
    }
    if (!retired) {
      await resetDetachedCandidate();
      return replay();
    }
    if (!sameFileIdentity(retired.identity, state.publishedIdentity)) {
      return abandonExternalTarget({ releaseCandidate: true });
    }
    state = await persistState({
      ...state,
      phase: 'published',
      publishedIdentity: retired.identity
    });
    if (state.publicationMode === 'copy') {
      await lifecycleFault('after_lifecycle_output_hash');
      await lifecycleFault('after_lifecycle_output_publish');
    }
  }

  return { state, shouldReplay: false };
};
