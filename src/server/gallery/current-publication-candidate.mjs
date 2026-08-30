import { basename, dirname } from 'node:path';

import {
  createOwnedPublicationCandidate,
  discoverOwnedPublicationCandidates,
  retireOwnedPublicationCandidate
} from '../../../engine/scripts/lib/exclusive-publication.mjs';
import {
  currentPublicationConflict,
  readStableCurrentPng
} from './current-publication-images.mjs';
import { GalleryServiceError, fail } from './errors.mjs';
import { syncGalleryDirectory } from './persistence.mjs';
import {
  fileIdentity,
  pngSnapshotsMatch,
  validFileIdentity
} from './publication-identity.mjs';
import { assertSafePath, projectPath } from './path-safety.mjs';

const sharedSafePath = (root, path, { targetMayBeMissing }) => assertSafePath(root, path, {
  mayBeMissing: targetMayBeMissing
});

const currentCandidateFault = (maybeFault) => async (stage, payload) => {
  if (stage === 'after_owned_candidate_container_create') {
    await maybeFault('after_current_candidate_container_create', payload);
  } else if (stage === 'after_owned_candidate_copy_before_path_identity') {
    await maybeFault('after_current_candidate_copy_before_path_identity', {
      candidatePath: payload.temporaryPath,
      candidateIdentity: payload.temporaryIdentity
    });
  } else if (stage === 'after_owned_candidate_copy_before_identity_marker') {
    await maybeFault('after_current_candidate_copy_before_identity_marker', {
      candidatePath: payload.temporaryPath,
      candidateIdentity: payload.temporaryIdentity
    });
  } else if (stage === 'after_owned_candidate_marker_anchor_create') {
    await maybeFault('after_current_candidate_marker_anchor_create', payload);
  } else if (stage === 'after_owned_candidate_identity_marker') {
    await maybeFault('after_current_candidate_identity_marker_before_journal', {
      candidatePath: payload.temporaryPath,
      candidateIdentity: payload.temporaryIdentity,
      markerPath: payload.markerPath
    });
  } else {
    await maybeFault(`current_${stage}`, payload);
  }
};

const readCandidate = (projectRoot, path) => readStableCurrentPng(projectRoot, path);

const candidateLocation = (projectRoot, journal) => {
  const candidatePath = projectPath(projectRoot, journal.candidatePath).absolute;
  const containerPath = dirname(candidatePath);
  return {
    candidatePath,
    containerPath,
    parentPath: dirname(containerPath)
  };
};

const discoverCurrentCandidate = async (projectRoot, journal) => {
  if (typeof journal.candidatePrefix !== 'string') {
    return Object.freeze({ candidate: null, retired: Object.freeze([]) });
  }
  const location = candidateLocation(projectRoot, journal);
  let discovered;
  try {
    discovered = await discoverOwnedPublicationCandidates({
      root: projectRoot,
      parentPath: location.parentPath,
      containerPrefix: journal.candidatePrefix,
      assertSafePath: sharedSafePath,
      fileIdentity,
      readCandidate: (path) => readCandidate(projectRoot, path),
      snapshotsMatch: pngSnapshotsMatch,
      expected: journal.next.snapshot
    });
  } catch (error) {
    if (error?.code === 'ENOENT'
      || (error instanceof GalleryServiceError && error.code === 'GALLERY_PATH_MISSING')) {
      return Object.freeze({ candidate: null, retired: Object.freeze([]) });
    }
    throw error;
  }
  return Object.freeze({
    candidate: discovered.candidates.find((item) => (
      item.temporaryPath === location.candidatePath
    )) ?? null,
    retired: Object.freeze(discovered.retired.filter((item) => (
      item.containerPath === location.containerPath
    )))
  });
};

export const validCurrentCandidateOwnership = (value) => value === null || Boolean(
  value && typeof value === 'object'
  && ['containerPath', 'markerPath', 'parentPath', 'containerPrefix']
    .every((key) => typeof value[key] === 'string')
  && validFileIdentity(value.containerIdentity)
  && validFileIdentity(value.markerIdentity)
  && ((value.anchorPath === null && value.anchorIdentity === null)
    || (typeof value.anchorPath === 'string' && validFileIdentity(value.anchorIdentity)))
);

export const prepareCurrentPublicationCandidate = async ({
  projectRoot,
  candidatePath,
  candidatePrefix,
  blobPath,
  expectedSnapshot,
  maybeFault
}) => {
  const containerPath = dirname(candidatePath);
  const containerName = basename(containerPath);
  if (!containerName.startsWith(candidatePrefix)) {
    fail('GALLERY_CURRENT_RECOVERY_REQUIRED', '设置当前主图候选命名空间无效', { status: 409 });
  }
  const prepared = await createOwnedPublicationCandidate({
    root: projectRoot,
    parentPath: dirname(containerPath),
    containerPrefix: candidatePrefix,
    sourcePath: blobPath,
    expected: expectedSnapshot,
    assertSafePath: sharedSafePath,
    fileIdentity,
    readCandidate: (path) => readCandidate(projectRoot, path),
    snapshotsMatch: pngSnapshotsMatch,
    syncDirectory: syncGalleryDirectory,
    conflict: currentPublicationConflict,
    maybeFault: currentCandidateFault(maybeFault),
    randomId: () => containerName.slice(candidatePrefix.length)
  });
  if (prepared.temporaryPath !== candidatePath) {
    fail('GALLERY_CURRENT_RECOVERY_REQUIRED', '设置当前主图候选路径与事务日志不一致', {
      status: 409
    });
  }
  return Object.freeze({
    identity: prepared.temporaryIdentity,
    ownership: prepared.ownership
  });
};

export const recoverCurrentPublicationCandidate = async ({
  projectRoot,
  journal,
  writeJournal,
  maybeFault = async () => {}
}) => {
  if (journal.phase !== 'candidate_reserving' || journal.candidateIdentity !== null) {
    return journal;
  }
  const discovered = await discoverCurrentCandidate(projectRoot, journal);
  if (!discovered.candidate) return journal;
  const recovered = {
    ...journal,
    phase: 'prepared',
    candidateIdentity: discovered.candidate.temporaryIdentity,
    candidateOwnership: discovered.candidate.ownership
  };
  await writeJournal(recovered);
  await maybeFault('after_current_candidate_recovery_identity_journal', {
    candidatePath: discovered.candidate.temporaryPath,
    candidateIdentity: discovered.candidate.temporaryIdentity
  });
  return recovered;
};

export const retireCurrentPublicationCandidate = async ({
  projectRoot,
  journal,
  maybeFault = async () => {}
}) => {
  if (typeof journal.candidatePrefix !== 'string') return false;
  const discovered = await discoverCurrentCandidate(projectRoot, journal);
  const ownerships = [
    ...(journal.candidateOwnership ? [journal.candidateOwnership] : []),
    ...discovered.retired
  ];
  let retired = false;
  for (const ownership of ownerships) {
    retired = await retireOwnedPublicationCandidate({
      root: projectRoot,
      ownership,
      assertSafePath: sharedSafePath,
      syncDirectory: syncGalleryDirectory,
      conflict: currentPublicationConflict,
      maybeFault: currentCandidateFault(maybeFault),
      fileIdentity
    }) || retired;
  }
  return retired;
};
