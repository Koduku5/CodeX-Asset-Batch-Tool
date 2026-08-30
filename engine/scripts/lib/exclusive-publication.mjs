import { constants as fsConstants } from "node:fs";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const syncRegularFile = async (target) => {
  let handle;
  try {
    handle = await fs.open(target, "r+");
    await handle.sync();
  } finally {
    await handle?.close().catch(() => {});
  }
};

const ownedCandidateDigest = (identity) => crypto.createHash("sha256").update(JSON.stringify({
  dev: identity.devExact ?? String(identity.dev),
  ino: identity.inoExact ?? String(identity.ino),
  size: identity.sizeExact ?? String(identity.size),
  birthtimeMs: String(identity.birthtimeMs),
  ctimeMs: String(identity.ctimeMs),
  mtimeMs: String(identity.mtimeMs),
}), "utf8").digest("hex");

const OWNER_DIRECTORY_PATTERN = /^owner-([a-f0-9]{64})$/u;

const assertCandidateParent = async (root, parentPath, assertSafePath) => {
  if (path.relative(root, parentPath) !== "") {
    await assertSafePath(root, parentPath, { targetMayBeMissing: false });
  }
  const parent = await fs.lstat(parentPath);
  if (!parent.isDirectory() || parent.isSymbolicLink()) {
    throw new Error(`publication candidate parent is not a safe directory: ${parentPath}`);
  }
};

/**
 * Discover candidate objects whose full filesystem identity was durably bound
 * into their private container. Files at legacy/deterministic public names are
 * deliberately ignored: a publication token or matching bytes is not proof of
 * ownership after a process restart.
 */
export const discoverOwnedPublicationCandidates = async ({
  root,
  parentPath,
  containerPrefix,
  assertSafePath,
  readCandidate,
  snapshotsMatch,
  expected,
} = {}) => {
  for (const dependency of [assertSafePath, readCandidate, snapshotsMatch]) {
    if (typeof dependency !== "function") {
      throw new TypeError("owned publication candidate dependencies must be functions");
    }
  }
  await assertCandidateParent(root, parentPath, assertSafePath);
  const entries = await fs.readdir(parentPath, { withFileTypes: true });
  const candidates = [];
  const retired = [];
  for (const entry of entries) {
    if (!entry.name.startsWith(containerPrefix)
      || !entry.isDirectory() || entry.isSymbolicLink()) continue;
    const containerPath = path.join(parentPath, entry.name);
    await assertSafePath(root, containerPath, { targetMayBeMissing: false });
    const contents = await fs.readdir(containerPath, { withFileTypes: true });
    const ownerEntries = contents.filter((item) => (
      item.isDirectory() && !item.isSymbolicLink() && OWNER_DIRECTORY_PATTERN.test(item.name)
    ));
    const candidateEntries = contents.filter((item) => (
      item.name === "candidate.png" && item.isFile() && !item.isSymbolicLink()
    ));
    if (ownerEntries.length !== 1) continue;
    const markerPath = path.join(containerPath, ownerEntries[0].name);
    await assertSafePath(root, markerPath, { targetMayBeMissing: false });
    if (candidateEntries.length === 0 && contents.length === 1) {
      retired.push(Object.freeze({ containerPath, markerPath, parentPath }));
      continue;
    }
    if (candidateEntries.length !== 1 || contents.length !== 2) continue;
    const temporaryPath = path.join(containerPath, "candidate.png");
    await assertSafePath(root, temporaryPath, { targetMayBeMissing: false });
    let candidate;
    try {
      candidate = await readCandidate(temporaryPath);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    const ownerDigest = ownerEntries[0].name.match(OWNER_DIRECTORY_PATTERN)?.[1];
    if (candidate.snapshot === null
      || !snapshotsMatch(candidate.snapshot, expected)
      || ownedCandidateDigest(candidate.identity) !== ownerDigest) continue;
    candidates.push(Object.freeze({
      temporaryPath,
      temporaryIdentity: candidate.identity,
      snapshot: candidate.snapshot,
      ownership: Object.freeze({ containerPath, markerPath, parentPath }),
    }));
  }
  return Object.freeze({
    candidates: Object.freeze(candidates),
    retired: Object.freeze(retired),
  });
};

/** Create and durably identify one fresh private candidate. */
export const createOwnedPublicationCandidate = async ({
  root,
  parentPath,
  containerPrefix,
  sourcePath,
  expected,
  assertSafePath,
  readCandidate,
  snapshotsMatch,
  syncDirectory,
  conflict,
  maybeFault = () => {},
  copyFile = fs.copyFile,
  randomId = crypto.randomUUID,
} = {}) => {
  for (const dependency of [
    assertSafePath,
    readCandidate,
    snapshotsMatch,
    syncDirectory,
    conflict,
    maybeFault,
    copyFile,
    randomId,
  ]) {
    if (typeof dependency !== "function") {
      throw new TypeError("owned publication candidate dependencies must be functions");
    }
  }
  await assertCandidateParent(root, parentPath, assertSafePath);
  const containerPath = path.join(parentPath, `${containerPrefix}${randomId()}`);
  await assertSafePath(root, containerPath, { targetMayBeMissing: true });
  await fs.mkdir(containerPath);
  await assertSafePath(root, containerPath, { targetMayBeMissing: false });
  const temporaryPath = path.join(containerPath, "candidate.png");
  await assertSafePath(root, temporaryPath, { targetMayBeMissing: true });
  await copyFile(sourcePath, temporaryPath, fsConstants.COPYFILE_EXCL);
  const candidate = await readCandidate(temporaryPath);
  if (candidate.snapshot === null || !snapshotsMatch(candidate.snapshot, expected)) {
    throw conflict("fresh exclusive publication candidate does not match its source");
  }
  await maybeFault("after_owned_candidate_copy_before_identity_marker", Object.freeze({
    temporaryPath,
    temporaryIdentity: candidate.identity,
  }));
  const markerPath = path.join(containerPath, `owner-${ownedCandidateDigest(candidate.identity)}`);
  await assertSafePath(root, markerPath, { targetMayBeMissing: true });
  await fs.mkdir(markerPath);
  await syncDirectory(containerPath);
  await syncDirectory(parentPath);
  await maybeFault("after_owned_candidate_identity_marker", Object.freeze({
    temporaryPath,
    temporaryIdentity: candidate.identity,
    markerPath,
  }));
  return Object.freeze({
    temporaryPath,
    temporaryIdentity: candidate.identity,
    snapshot: candidate.snapshot,
    ownership: Object.freeze({ containerPath, markerPath, parentPath }),
  });
};

/** Retire only empty namespace scaffolding after its exact candidate is gone. */
export const retireOwnedPublicationCandidate = async ({
  root,
  ownership,
  assertSafePath,
  syncDirectory,
  conflict,
  missingAllowed = false,
} = {}) => {
  for (const dependency of [assertSafePath, syncDirectory, conflict]) {
    if (typeof dependency !== "function") {
      throw new TypeError("owned publication retirement dependencies must be functions");
    }
  }
  if (!ownership) return false;
  const { containerPath, markerPath, parentPath } = ownership;
  try {
    await assertSafePath(root, markerPath, { targetMayBeMissing: false });
    const marker = await fs.lstat(markerPath);
    if (!marker.isDirectory() || marker.isSymbolicLink()
      || (await fs.readdir(markerPath)).length !== 0) {
      throw conflict("publication candidate owner marker changed before retirement");
    }
    await fs.rmdir(markerPath);
    await assertSafePath(root, containerPath, { targetMayBeMissing: false });
    const container = await fs.lstat(containerPath);
    if (!container.isDirectory() || container.isSymbolicLink()
      || (await fs.readdir(containerPath)).length !== 0) {
      throw conflict("publication candidate container is not empty after exact retirement");
    }
    await fs.rmdir(containerPath);
    await syncDirectory(parentPath);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT" && missingAllowed) return false;
    throw error;
  }
};

/**
 * Publish one prepared file into a previously absent namespace entry.
 * Callers may publish an already-journaled private candidate with a no-replace
 * move when crash recovery must prove the exact object across namespace install.
 * Other callers retain exclusive-copy or single-inode hard-link publication.
 */
export const installExclusivePublication = async ({
  root,
  sourcePath,
  targetPath,
  preparedIdentity,
  expected,
  assertSafePath,
  readSnapshot,
  snapshotsMatch,
  fileIdentity,
  sameFileIdentity,
  sameFileAcrossPublicationRename = null,
  preparedIdentitySurvivesHardLink,
  unlinkSourceAnchored,
  syncDirectory,
  conflict,
  maybeFault = () => {},
  faultPayload = () => ({}),
  retractPublishedTarget,
  platform = process.platform,
  linkFile = fs.link,
  copyFile = fs.copyFile,
  moveFileNoReplace = null,
  lstat = fs.lstat,
  syncPublishedFile = syncRegularFile,
  publicationMode = platform === "win32" ? "copy" : "link",
} = {}) => {
  for (const dependency of [
    assertSafePath,
    readSnapshot,
    snapshotsMatch,
    fileIdentity,
    sameFileIdentity,
    preparedIdentitySurvivesHardLink,
    unlinkSourceAnchored,
    syncDirectory,
    conflict,
    maybeFault,
    faultPayload,
    retractPublishedTarget,
    linkFile,
    copyFile,
    lstat,
    syncPublishedFile,
  ]) {
    if (typeof dependency !== "function") {
      throw new TypeError("exclusive publication dependencies must be functions");
    }
  }
  if (!["copy", "link", "move"].includes(publicationMode)) {
    throw new TypeError("exclusive publication mode must be copy, link, or move");
  }
  const copyPublication = publicationMode === "copy";
  const movePublication = publicationMode === "move";
  if (movePublication && (typeof moveFileNoReplace !== "function"
    || typeof sameFileAcrossPublicationRename !== "function")) {
    throw new TypeError("move publication dependencies must be functions");
  }
  let published = false;
  let targetOwnershipIdentity = null;
  let sourceIdentity = null;
  try {
    try {
      await assertSafePath(root, sourcePath, { targetMayBeMissing: false });
      await assertSafePath(root, targetPath, { targetMayBeMissing: true });
      if (movePublication) {
        const sourceInfo = await lstat(sourcePath);
        sourceIdentity = fileIdentity(sourceInfo);
        if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink()
          || !sameFileIdentity(sourceIdentity, preparedIdentity)) {
          throw conflict("exclusive publication source changed before no-replace move");
        }
        await maybeFault("after_source_identity_capture_before_namespace_install", Object.freeze(
          faultPayload({
            sourceIdentity,
            targetIdentity: null,
            copyPublication,
            movePublication,
          }),
        ));
      }
      await maybeFault("before_namespace_install_path_revalidation", Object.freeze(
        faultPayload({
          sourceIdentity: sourceIdentity ?? preparedIdentity,
          targetIdentity: null,
          copyPublication,
          movePublication,
        }),
      ));
      // The fault seam intentionally precedes the final validation so tests
      // and recovery probes can replace an intermediate directory at the last
      // observable boundary without allowing publication to escape the root.
      await assertSafePath(root, sourcePath, { targetMayBeMissing: false });
      await assertSafePath(root, targetPath, { targetMayBeMissing: true });
      if (movePublication) {
        await moveFileNoReplace(sourcePath, targetPath, { expectedIdentity: sourceIdentity });
      } else if (copyPublication) {
        await copyFile(sourcePath, targetPath, fsConstants.COPYFILE_EXCL);
      } else {
        await linkFile(sourcePath, targetPath);
      }
      published = true;
    } catch (error) {
      if (error?.code === "EEXIST") throw conflict("exclusive publication target is occupied");
      if (error?.code === "ESOURCECHANGED") {
        const sourceConflict = conflict(
          "exclusive publication source changed before exact namespace install",
        );
        sourceConflict.publicationSourceChanged = true;
        sourceConflict.cause = error;
        throw sourceConflict;
      }
      throw error;
    }

    await maybeFault("after_namespace_install_before_target_identity_capture", Object.freeze(faultPayload({
      sourceIdentity: sourceIdentity ?? preparedIdentity,
      targetIdentity: null,
      copyPublication,
      movePublication,
    })));

    await assertSafePath(root, targetPath, { targetMayBeMissing: false });
    const targetInfo = await lstat(targetPath);
    const capturedTargetIdentity = fileIdentity(targetInfo);
    if (!targetInfo.isFile() || targetInfo.isSymbolicLink()) {
      throw conflict("exclusive publication target is not owned by the prepared candidate");
    }
    if (movePublication
      && !sameFileAcrossPublicationRename(preparedIdentity, capturedTargetIdentity)) {
      try {
        targetOwnershipIdentity = capturedTargetIdentity;
        await retractPublishedTarget(Object.freeze({
          targetPath,
          targetIdentity: capturedTargetIdentity,
          sourcePath,
          sourceIdentity,
          copyPublication,
          movePublication,
          sourceMismatch: true,
          cause: conflict("exclusive publication source changed inside no-replace move"),
        }));
        published = false;
      } catch (restoreError) {
        if (restoreError?.simulateProcessCrash === true) throw restoreError;
        const sourceConflict = conflict(
          "exclusive publication moved an unowned source and could not restore it",
        );
        sourceConflict.cause = restoreError;
        throw sourceConflict;
      }
      throw conflict("exclusive publication source changed inside no-replace move");
    }
    // Once this identity is proven to be the prepared object, it becomes the
    // exact rollback token for every later namespace transition.
    targetOwnershipIdentity = capturedTargetIdentity;
    await maybeFault("after_target_identity_capture_before_source_validation", Object.freeze(faultPayload({
      sourceIdentity: preparedIdentity,
      targetIdentity: targetOwnershipIdentity,
      copyPublication,
      movePublication,
    })));
    if (!movePublication && !copyPublication
      && !preparedIdentitySurvivesHardLink(preparedIdentity, capturedTargetIdentity)) {
      throw conflict("exclusive publication target is not owned by the prepared candidate");
    }

    if (!movePublication) {
      await assertSafePath(root, sourcePath, { targetMayBeMissing: false });
      const sourceInfo = await lstat(sourcePath);
      sourceIdentity = fileIdentity(sourceInfo);
      if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink()
        || (copyPublication
          ? !sameFileIdentity(sourceIdentity, preparedIdentity)
          : !sameFileIdentity(sourceIdentity, capturedTargetIdentity)
            || !preparedIdentitySurvivesHardLink(preparedIdentity, sourceIdentity))) {
        throw conflict("exclusive publication source identity changed after namespace creation");
      }
    }

    if (copyPublication || movePublication) {
      await syncPublishedFile(targetPath);
      await syncDirectory(path.dirname(targetPath));
      await assertSafePath(root, targetPath, { targetMayBeMissing: false });
      const durableTargetInfo = await lstat(targetPath);
      if (!durableTargetInfo.isFile() || durableTargetInfo.isSymbolicLink()
        || !sameFileIdentity(targetOwnershipIdentity, fileIdentity(durableTargetInfo))) {
        throw conflict("exclusive publication target changed while becoming durable");
      }
    }

    await maybeFault("after_link_identity", Object.freeze(faultPayload({
      sourceIdentity,
      targetIdentity: targetOwnershipIdentity,
      copyPublication,
      movePublication,
    })));
    if (!movePublication) {
      await unlinkSourceAnchored({
        sourcePath,
        expectedIdentity: sourceIdentity,
        syncDirectory,
        maybeFault,
      });
    }
    await assertSafePath(root, targetPath, { targetMayBeMissing: false });
    const postUnlinkInfo = await lstat(targetPath);
    const postUnlinkIdentity = fileIdentity(postUnlinkInfo);
    const retainedOwnership = copyPublication || movePublication
      ? sameFileIdentity(targetOwnershipIdentity, postUnlinkIdentity)
      : preparedIdentitySurvivesHardLink(targetOwnershipIdentity, postUnlinkIdentity);
    if (!postUnlinkInfo.isFile() || postUnlinkInfo.isSymbolicLink() || !retainedOwnership) {
      throw conflict("exclusive publication target changed while retiring its candidate alias");
    }
    // Retiring a hard-link alias legitimately changes ctime. Refresh the
    // rollback token once at that boundary; every later rollback comparison
    // can then use the full identity instead of ignoring mutable timestamps.
    targetOwnershipIdentity = postUnlinkIdentity;
    await maybeFault("after_candidate_unlink", Object.freeze(faultPayload({
      sourceIdentity,
      targetIdentity: targetOwnershipIdentity,
      copyPublication,
      movePublication,
    })));

    await assertSafePath(root, targetPath, { targetMayBeMissing: false });
    const beforeInfo = await lstat(targetPath);
    const beforeHash = fileIdentity(beforeInfo);
    const targetStillOwned = sameFileIdentity(targetOwnershipIdentity, beforeHash);
    if (!beforeInfo.isFile() || beforeInfo.isSymbolicLink() || !targetStillOwned) {
      throw conflict("exclusive publication target changed before hash verification");
    }
    const installed = await readSnapshot(targetPath);
    await maybeFault("after_published_hash", Object.freeze(faultPayload({
      sourceIdentity,
      targetIdentity: targetOwnershipIdentity,
      beforeHash,
      snapshot: installed === null ? null : Object.freeze(installed),
      copyPublication,
      movePublication,
    })));
    const afterInfo = await lstat(targetPath);
    const afterHash = fileIdentity(afterInfo);
    await assertSafePath(root, targetPath, { targetMayBeMissing: false });
    if (!afterInfo.isFile() || afterInfo.isSymbolicLink()
      || !snapshotsMatch(installed, expected)
      || !sameFileIdentity(beforeHash, afterHash)) {
      throw conflict("exclusive publication content or identity changed during verification");
    }
    return Object.freeze(installed);
  } catch (error) {
    if (error?.simulateProcessCrash === true) throw error;
    if (published && targetOwnershipIdentity !== null) {
      try {
        await retractPublishedTarget(Object.freeze({
          targetPath,
          targetIdentity: targetOwnershipIdentity,
          sourcePath,
          sourceIdentity,
          copyPublication,
          movePublication,
          sourceMismatch: false,
          cause: error,
        }));
      } catch (cleanupError) {
        if (cleanupError?.simulateProcessCrash === true) throw cleanupError;
        const rollbackConflict = conflict(
          "exclusive publication failed and its exact target could not be retracted",
        );
        rollbackConflict.cause = new AggregateError([error, cleanupError]);
        throw rollbackConflict;
      }
    }
    throw error;
  }
};
