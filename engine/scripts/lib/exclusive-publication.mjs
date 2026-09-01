import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import {
  capturedIdentitySurvivesPublicationRename,
  moveFileNoReplace as moveExactFileNoReplace,
} from "./exact-namespace.mjs";

export {
  createOwnedPublicationCandidate,
  discoverOwnedPublicationCandidates,
  retireOwnedPublicationCandidate,
} from "./owned-publication-candidate.mjs";

const wait = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs));
const WINDOWS_SYNC_RETRY_DELAYS_MS = Object.freeze([15, 30, 60]);
const WINDOWS_SYNC_RETRYABLE_CODES = new Set(["EACCES", "EBUSY", "EPERM"]);

export const syncRegularFile = async (target, {
  openFile = fs.open,
  platform = process.platform,
  retryDelays = WINDOWS_SYNC_RETRY_DELAYS_MS,
  waitForRetry = wait,
} = {}) => {
  for (let attempt = 0; ; attempt += 1) {
    let handle;
    let failure = null;
    try {
      handle = await openFile(target, "r+");
      await handle.sync();
    } catch (error) {
      failure = error;
    } finally {
      await handle?.close().catch(() => {});
    }
    if (failure === null) return;
    if (platform !== "win32"
      || !WINDOWS_SYNC_RETRYABLE_CODES.has(failure?.code)
      || attempt >= retryDelays.length) {
      throw failure;
    }
    await waitForRetry(retryDelays[attempt]);
  }
};

/**
 * Publish one prepared file into a previously absent namespace entry.
 * Callers may publish an already-journaled private candidate with a no-replace
 * move when crash recovery must prove the exact object across namespace install.
 * The publication mode is literal: copy uses COPYFILE_EXCL, move installs the
 * exact prepared object, and link creates a single-inode hard-link namespace.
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
  sameFileAcrossPublicationRename = capturedIdentitySurvivesPublicationRename,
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
  moveFileNoReplace = moveExactFileNoReplace,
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
  const exactMovePublication = movePublication;
  if (exactMovePublication && (typeof moveFileNoReplace !== "function"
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
      if (exactMovePublication) {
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
      if (exactMovePublication) {
        await moveFileNoReplace(sourcePath, targetPath, {
          expectedIdentity: sourceIdentity,
          root,
        });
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
    if (exactMovePublication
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
    if (!exactMovePublication && !copyPublication
      && !preparedIdentitySurvivesHardLink(preparedIdentity, capturedTargetIdentity)) {
      throw conflict("exclusive publication target is not owned by the prepared candidate");
    }

    if (!exactMovePublication) {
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
    if (!exactMovePublication) {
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
