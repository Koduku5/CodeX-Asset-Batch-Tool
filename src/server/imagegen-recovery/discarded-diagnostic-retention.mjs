import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { copyFile, lstat, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';

import { installExclusivePublication } from '../../../engine/scripts/lib/exclusive-publication.mjs';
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
const identity = (info) => Object.freeze({
  dev: info.dev,
  ino: info.ino,
  size: info.size,
  birthtimeMs: info.birthtimeMs,
  ctimeMs: info.ctimeMs,
  mtimeMs: info.mtimeMs
});
const sameIdentity = (left, right) => left?.dev === right?.dev
  && left?.ino === right?.ino && left?.size === right?.size
  && left?.birthtimeMs === right?.birthtimeMs
  && left?.ctimeMs === right?.ctimeMs && left?.mtimeMs === right?.mtimeMs;
const snapshotsMatch = (left, right) => left?.sha256 === right?.sha256
  && left?.size === right?.size;
const conflict = (message) => Object.assign(new Error(message), {
  code: 'DISCARDED_DIAGNOSTIC_CONFLICT'
});

const readStableSnapshot = async (root, target) => {
  await assertSafeOutputPath(root, target, { targetMayBeMissing: false });
  const beforeInfo = await lstat(target);
  if (!beforeInfo.isFile() || beforeInfo.isSymbolicLink()) {
    throw conflict('discarded diagnostic path is not a safe regular file');
  }
  const before = identity(beforeInfo);
  const bytes = await readFile(target);
  const afterInfo = await lstat(target);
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

const unlinkAnchored = async ({ root, target, expectedIdentity, syncDirectory }) => {
  await assertSafeOutputPath(root, target, { targetMayBeMissing: false });
  const info = await lstat(target);
  if (!info.isFile() || info.isSymbolicLink()
    || !sameIdentity(identity(info), expectedIdentity)) {
    throw conflict('discarded diagnostic candidate changed before cleanup');
  }
  await unlink(target);
  await syncDirectory(dirname(target));
  return true;
};

const syncRegularFile = async (target) => {
  let handle;
  try {
    handle = await open(target, 'r+');
    await handle.sync();
  } finally {
    await handle?.close().catch(() => undefined);
  }
};

const retainExactPng = async ({
  diagnosticRoot,
  sourcePath,
  targetPath,
  expectedSha256,
  syncDirectory,
  syncFile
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
  try {
    const existing = await readStableSnapshot(diagnosticRoot, targetPath);
    if (snapshotsMatch(existing, sourceSnapshot)) {
      await syncFile(targetPath);
      await syncDirectory(dirname(targetPath));
      return targetPath;
    }
    throw conflict('discarded diagnostic target conflicts with the exact PNG');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }

  const candidatePath = join(diagnosticRoot, '.quarantined-result.publish.tmp');
  await assertSafeOutputPath(diagnosticRoot, candidatePath, { targetMayBeMissing: true });
  try {
    const candidate = await readStableSnapshot(diagnosticRoot, candidatePath);
    if (!snapshotsMatch(candidate, sourceSnapshot)) {
      if (candidate.size >= sourceSnapshot.size) {
        throw conflict('complete discarded diagnostic candidate has a different hash');
      }
      const candidateInfo = await lstat(candidatePath);
      await unlinkAnchored({
        root: diagnosticRoot,
        target: candidatePath,
        expectedIdentity: identity(candidateInfo),
        syncDirectory
      });
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  try {
    await copyFile(sourcePath, candidatePath, fsConstants.COPYFILE_EXCL);
    await syncFile(candidatePath);
    await syncDirectory(diagnosticRoot);
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
  }
  const candidateSnapshot = await readStableSnapshot(diagnosticRoot, candidatePath);
  if (!snapshotsMatch(candidateSnapshot, sourceSnapshot)) {
    throw conflict('discarded diagnostic candidate hash changed before publication');
  }
  const candidateInfo = await lstat(candidatePath);
  await installExclusivePublication({
    root: diagnosticRoot,
    sourcePath: candidatePath,
    targetPath,
    preparedIdentity: identity(candidateInfo),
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
      syncDirectory
    }),
    syncDirectory,
    conflict,
    platform: 'win32',
    syncPublishedFile: syncFile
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
  syncFile = syncRegularFile
} = {}) => {
  if (!managedCodexWorkspace
    || typeof managedCodexWorkspace.prepareClaimStaging !== 'function'
    || typeof writeJsonFileAtomicImpl !== 'function'
    || typeof syncDirectory !== 'function' || typeof syncFile !== 'function') {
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
        syncFile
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
