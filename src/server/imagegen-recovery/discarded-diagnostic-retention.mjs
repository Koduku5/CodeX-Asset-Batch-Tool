import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';

import {
  createOwnedPublicationCandidate,
  discoverOwnedPublicationCandidates,
  installExclusivePublication,
  retireOwnedPublicationCandidate
} from '../../../engine/scripts/lib/exclusive-publication.mjs';
import {
  captureFileIdentity as identity,
  cleanupExactNamespaceEntry,
  sameCapturedFileIdentity as sameIdentity,
  unlinkFileExact
} from '../../../engine/scripts/lib/exact-namespace.mjs';
import { syncDirectoryBestEffort } from '../../../engine/scripts/lib/pipeline-runtime/runtime-core.mjs';
import { assertSafeOutputPath } from '../../../engine/scripts/lib/pipeline_runtime.mjs';
import {
  quarantinedResultSha256,
  validateQuarantinedResult
} from '../builtin-generation/quarantined-result-contract.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';

const RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
const SHA256 = /^[0-9a-f]{64}$/u;
const canonicalJson = (value) => `${JSON.stringify(value, null, 2)}\n`;
const snapshotsMatch = (left, right) => left?.sha256 === right?.sha256
  && left?.size === right?.size;
const conflict = (message) => Object.assign(new Error(message), {
  code: 'DISCARDED_DIAGNOSTIC_CONFLICT'
});

const readStableSnapshot = async (root, target) => {
  await assertSafeOutputPath(root, target, { targetMayBeMissing: false });
  const beforeInfo = await lstat(target, { bigint: true });
  if (!beforeInfo.isFile() || beforeInfo.isSymbolicLink()) {
    throw conflict('discarded diagnostic path is not a safe regular file');
  }
  const before = identity(beforeInfo);
  const bytes = await readFile(target);
  const afterInfo = await lstat(target, { bigint: true });
  await assertSafeOutputPath(root, target, { targetMayBeMissing: false });
  if (!afterInfo.isFile() || afterInfo.isSymbolicLink()
    || !sameIdentity(before, identity(afterInfo))) {
    throw conflict('discarded diagnostic file changed while hashing');
  }
  return Object.freeze({
    sha256: createHash('sha256').update(bytes).digest('hex'),
    size: bytes.length
  });
};

const unlinkAnchored = async ({
  root,
  target,
  expectedIdentity,
  syncDirectory,
  maybeFault = async () => {},
  exactFaultStage = 'after_candidate_identity_before_exact_unlink',
  missingAllowed = false,
  platform = process.platform,
  unlinkExact = unlinkFileExact
}) => cleanupExactNamespaceEntry({
  root,
  targetPath: target,
  expectedIdentity,
  assertSafePath: assertSafeOutputPath,
  fileIdentity: identity,
  sameFileIdentity: sameIdentity,
  syncDirectory,
  conflict,
  missingMessage: 'discarded diagnostic candidate disappeared before cleanup',
  changedBeforeMessage: 'discarded diagnostic candidate changed before cleanup',
  changedDuringMessage: 'discarded diagnostic candidate changed during exact cleanup',
  maybeFault,
  afterIdentityFaultStage: exactFaultStage,
  faultPayload: () => ({ target, expectedIdentity }),
  missingAllowed,
  platform,
  unlinkExact
});

const syncRegularFile = async (target) => {
  let handle;
  try {
    handle = await open(target, 'r+');
    await handle.sync();
  } finally {
    await handle?.close().catch(() => undefined);
  }
};

const readStableCandidate = async ({ root, target, syncFile }) => {
  await assertSafeOutputPath(root, target, { targetMayBeMissing: false });
  const beforeInfo = await lstat(target, { bigint: true });
  if (!beforeInfo.isFile() || beforeInfo.isSymbolicLink()) {
    throw conflict('discarded diagnostic candidate is not a safe regular file');
  }
  const before = identity(beforeInfo);
  await syncFile(target);
  const snapshot = await readStableSnapshot(root, target);
  const afterInfo = await lstat(target, { bigint: true });
  const after = identity(afterInfo);
  await assertSafeOutputPath(root, target, { targetMayBeMissing: false });
  if (!afterInfo.isFile() || afterInfo.isSymbolicLink() || !sameIdentity(before, after)) {
    throw conflict('discarded diagnostic candidate changed while becoming durable');
  }
  return Object.freeze({ snapshot, identity: after });
};

const retainExactPng = async ({
  diagnosticRoot,
  sourcePath,
  targetPath,
  expectedSha256,
  syncDirectory,
  syncFile,
  maybeFault
}) => {
  if (!isAbsolute(sourcePath) || !SHA256.test(expectedSha256)) {
    throw new TypeError('discarded diagnostic PNG identity is invalid');
  }
  const sourceInfo = await lstat(sourcePath);
  if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink()) {
    throw conflict('discarded diagnostic source is not an exact regular file');
  }
  const sourceBytes = await readFile(sourcePath);
  const sourceSnapshot = Object.freeze({
    sha256: createHash('sha256').update(sourceBytes).digest('hex'),
    size: sourceBytes.length
  });
  if (sourceSnapshot.sha256 !== expectedSha256) {
    throw Object.assign(new Error('discarded diagnostic source hash changed'), {
      code: 'PNG_SHA256_MISMATCH'
    });
  }
  let existing = null;
  try {
    existing = await readStableSnapshot(diagnosticRoot, targetPath);
    if (snapshotsMatch(existing, sourceSnapshot)) {
      await syncFile(targetPath);
      await syncDirectory(dirname(targetPath));
    } else {
      throw conflict('discarded diagnostic target conflicts with the exact PNG');
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }

  const containerPrefix = `.quarantined-result.${expectedSha256.slice(0, 32)}.publish-candidate-`;
  const owned = await discoverOwnedPublicationCandidates({
    root: diagnosticRoot,
    parentPath: diagnosticRoot,
    containerPrefix,
    assertSafePath: assertSafeOutputPath,
    fileIdentity: identity,
    readCandidate: (target) => readStableCandidate({
      root: diagnosticRoot,
      target,
      syncFile
    }),
    snapshotsMatch,
    expected: sourceSnapshot
  });
  for (const retired of owned.retired) {
    await retireOwnedPublicationCandidate({
      root: diagnosticRoot,
      ownership: retired,
      assertSafePath: assertSafeOutputPath,
      syncDirectory,
      conflict,
      missingAllowed: true,
      maybeFault
    });
  }
  if (existing !== null) {
    for (const stale of owned.candidates) {
      await unlinkAnchored({
        root: diagnosticRoot,
        target: stale.temporaryPath,
        expectedIdentity: stale.temporaryIdentity,
        syncDirectory,
        maybeFault,
        missingAllowed: true
      });
      await retireOwnedPublicationCandidate({
        root: diagnosticRoot,
        ownership: stale.ownership,
        assertSafePath: assertSafeOutputPath,
        syncDirectory,
        conflict,
        missingAllowed: true,
        maybeFault
      });
    }
    return targetPath;
  }
  const candidate = owned.candidates[0] ?? await createOwnedPublicationCandidate({
    root: diagnosticRoot,
    parentPath: diagnosticRoot,
    containerPrefix,
    sourcePath,
    expected: sourceSnapshot,
    assertSafePath: assertSafeOutputPath,
    fileIdentity: identity,
    readCandidate: (target) => readStableCandidate({
      root: diagnosticRoot,
      target,
      syncFile
    }),
    snapshotsMatch,
    syncDirectory,
    conflict,
    maybeFault
  });
  await installExclusivePublication({
    root: diagnosticRoot,
    sourcePath: candidate.temporaryPath,
    targetPath,
    preparedIdentity: candidate.temporaryIdentity,
    expected: sourceSnapshot,
    assertSafePath: assertSafeOutputPath,
    readSnapshot: (target) => readStableSnapshot(diagnosticRoot, target),
    snapshotsMatch,
    fileIdentity: identity,
    sameFileIdentity: sameIdentity,
    preparedIdentitySurvivesHardLink: sameIdentity,
    unlinkSourceAnchored: ({ sourcePath: target, expectedIdentity }) => unlinkAnchored({
      root: diagnosticRoot,
      target,
      expectedIdentity,
      syncDirectory,
      maybeFault
    }),
    retractPublishedTarget: ({ targetPath: target, targetIdentity, sourceMismatch }) => (
      sourceMismatch ? undefined : unlinkAnchored({
        root: diagnosticRoot,
        target,
        expectedIdentity: targetIdentity,
        syncDirectory,
        maybeFault,
        exactFaultStage: 'after_target_retract_identity_before_exact_unlink'
      })
    ),
    syncDirectory,
    conflict,
    maybeFault,
    platform: process.platform,
    publicationMode: process.platform === 'win32' ? 'move' : 'link',
    lstat: (target) => lstat(target, { bigint: true }),
    syncPublishedFile: syncFile
  });
  await retireOwnedPublicationCandidate({
    root: diagnosticRoot,
    ownership: candidate.ownership,
    assertSafePath: assertSafeOutputPath,
    syncDirectory,
    conflict,
    missingAllowed: true,
    maybeFault
  });
  return targetPath;
};

const readMarkerOrNull = async (root, target) => {
  try {
    await assertSafeOutputPath(root, target, { targetMayBeMissing: false });
    const info = await lstat(target);
    if (!info.isFile() || info.isSymbolicLink()) throw conflict('retention marker is unsafe');
    return await readFile(target, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
};

export const createDiscardedDiagnosticRetentionPort = ({
  managedCodexWorkspace,
  writeJsonFileAtomicImpl = writeJsonFileAtomic,
  syncDirectory = syncDirectoryBestEffort,
  syncFile = syncRegularFile,
  maybeFault = async () => {}
} = {}) => {
  if (!managedCodexWorkspace
    || typeof managedCodexWorkspace.prepareClaimStaging !== 'function'
    || typeof writeJsonFileAtomicImpl !== 'function'
    || typeof syncDirectory !== 'function' || typeof syncFile !== 'function'
    || typeof maybeFault !== 'function') {
    throw new TypeError('discarded diagnostic retention dependencies are incomplete');
  }
  const retainDiscarded = async ({
    quarantinedResult: rawResult,
    retiredClaim,
    retainForMilliseconds,
    projectIntegrityBlocked
  } = {}) => {
    const quarantinedResult = validateQuarantinedResult(rawResult);
    const disposition = retiredClaim?.integrityDispositions?.at(-1) ?? null;
    if (retainForMilliseconds !== RETENTION_MS
      || typeof projectIntegrityBlocked !== 'boolean'
      || retiredClaim?.state?.overlay !== 'retired'
      || retiredClaim?.fence?.claimId !== quarantinedResult.claimId
      || retiredClaim?.fence?.executionId !== quarantinedResult.executionId
      || retiredClaim?.fence?.lane !== quarantinedResult.lane
      || disposition?.action !== 'discard_quarantined_result'
      || typeof disposition.resolvedAt !== 'string'
      || !Number.isFinite(Date.parse(disposition.resolvedAt))) {
      throw new TypeError('discarded diagnostic retention is not bound to an exact retired claim');
    }
    const staging = await managedCodexWorkspace.prepareClaimStaging({
      projectId: retiredClaim.fence.projectId,
      lane: retiredClaim.fence.lane,
      executionId: retiredClaim.fence.executionId,
      claimId: retiredClaim.fence.claimId
    });
    const diagnosticRoot = join(staging.stagingPath, 'discarded-diagnostic');
    await mkdir(diagnosticRoot, { recursive: true });
    await assertSafeOutputPath(staging.stagingPath, diagnosticRoot, {
      targetMayBeMissing: false
    });
    let diagnosticImagePath = null;
    if (quarantinedResult.generatedImagePath !== null
      || quarantinedResult.pngSha256 !== null) {
      if (quarantinedResult.generatedImagePath === null
        || quarantinedResult.pngSha256 === null) {
        throw new TypeError('discarded diagnostic PNG path and hash must be present together');
      }
      diagnosticImagePath = await retainExactPng({
        diagnosticRoot,
        sourcePath: quarantinedResult.generatedImagePath,
        targetPath: join(diagnosticRoot, 'quarantined-result.png'),
        expectedSha256: quarantinedResult.pngSha256,
        syncDirectory,
        syncFile,
        maybeFault
      });
    }
    const marker = Object.freeze({
      version: 1,
      kind: 'imagegen-discarded-diagnostic-retention',
      projectId: retiredClaim.fence.projectId,
      lane: retiredClaim.fence.lane,
      executionId: retiredClaim.fence.executionId,
      claimId: retiredClaim.fence.claimId,
      discardedAt: disposition.resolvedAt,
      deleteAfter: new Date(Date.parse(disposition.resolvedAt) + RETENTION_MS).toISOString(),
      projectIntegrityBlocked,
      quarantinedResultSha256: quarantinedResultSha256(quarantinedResult),
      diagnosticImagePath,
      pngSha256: quarantinedResult.pngSha256,
      quarantinedResult
    });
    const markerPath = join(diagnosticRoot, 'retention.v1.json');
    const expected = canonicalJson(marker);
    const existing = await readMarkerOrNull(diagnosticRoot, markerPath);
    if (existing !== null) {
      if (existing !== expected) throw conflict('discarded diagnostic retention marker is immutable');
      return true;
    }
    await assertSafeOutputPath(diagnosticRoot, markerPath, { targetMayBeMissing: true });
    await writeJsonFileAtomicImpl(markerPath, marker);
    await syncDirectory(diagnosticRoot);
    return true;
  };
  return Object.freeze({ retainDiscarded });
};
