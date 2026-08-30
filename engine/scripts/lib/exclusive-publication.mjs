import { constants as fsConstants } from "node:fs";
import { randomUUID } from "node:crypto";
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

/**
 * Publish one prepared file into a previously absent namespace entry.
 * Windows uses COPYFILE_EXCL because hard-link creation is not a portable
 * publication primitive there; other platforms retain the single-inode link
 * path. Callers keep domain-specific path, PNG, and identity validation.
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
  preparedIdentitySurvivesHardLink,
  unlinkSourceAnchored,
  syncDirectory,
  conflict,
  maybeFault = () => {},
  faultPayload = () => ({}),
  platform = process.platform,
  linkFile = fs.link,
  copyFile = fs.copyFile,
  lstat = fs.lstat,
  unlink = fs.unlink,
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
    linkFile,
    copyFile,
    lstat,
    unlink,
    syncPublishedFile,
  ]) {
    if (typeof dependency !== "function") {
      throw new TypeError("exclusive publication dependencies must be functions");
    }
  }
  if (!["copy", "link"].includes(publicationMode)) {
    throw new TypeError("exclusive publication mode must be copy or link");
  }
  const copyPublication = publicationMode === "copy";
  let published = false;
  let targetOwnershipIdentity = null;
  let sourceIdentity = null;
  try {
    try {
      if (copyPublication) {
        await copyFile(sourcePath, targetPath, fsConstants.COPYFILE_EXCL);
      } else {
        await linkFile(sourcePath, targetPath);
      }
      published = true;
    } catch (error) {
      if (error?.code === "EEXIST") throw conflict("exclusive publication target is occupied");
      throw error;
    }

    // This boundary intentionally runs before any target identity is captured.
    // A process-exit fault here therefore leaves the same durable namespace
    // state that recovery must identify from its caller-owned source token.
    await maybeFault("after_namespace_create_before_identity", Object.freeze(faultPayload({
      sourceIdentity: preparedIdentity,
      copyPublication,
    })));

    await assertSafePath(root, targetPath, { targetMayBeMissing: false });
    const targetInfo = await lstat(targetPath);
    const capturedTargetIdentity = fileIdentity(targetInfo);
    if (!targetInfo.isFile() || targetInfo.isSymbolicLink()) {
      throw conflict("exclusive publication target is not owned by the prepared candidate");
    }
    // Namespace creation succeeded, so this exact identity is the rollback
    // token even when the linked source was swapped inside the syscall window.
    // It is captured before comparing the prepared identity so that rejecting
    // that race cannot leave the just-created target behind.
    targetOwnershipIdentity = capturedTargetIdentity;
    if (!copyPublication
      && !preparedIdentitySurvivesHardLink(preparedIdentity, capturedTargetIdentity)) {
      throw conflict("exclusive publication target is not owned by the prepared candidate");
    }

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

    if (copyPublication) {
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
    })));
    await unlinkSourceAnchored({
      sourcePath,
      expectedIdentity: sourceIdentity,
      syncDirectory,
      maybeFault,
    });
    await assertSafePath(root, targetPath, { targetMayBeMissing: false });
    const postUnlinkInfo = await lstat(targetPath);
    const postUnlinkIdentity = fileIdentity(postUnlinkInfo);
    const retainedOwnership = copyPublication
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
    if (published && targetOwnershipIdentity !== null) {
      let retracted = false;
      const privateTarget = `${targetPath}.${randomUUID()}.exclusive-retract`;
      try {
        await assertSafePath(root, targetPath, { targetMayBeMissing: false });
        await fs.rename(targetPath, privateTarget);
        await syncDirectory(path.dirname(targetPath));
        const movedInfo = await lstat(privateTarget);
        const movedIdentity = fileIdentity(movedInfo);
        const stillOwned = movedInfo.isFile() && !movedInfo.isSymbolicLink()
          && targetOwnershipIdentity.dev === movedIdentity.dev
          && targetOwnershipIdentity.ino === movedIdentity.ino
          && targetOwnershipIdentity.size === movedIdentity.size
          && targetOwnershipIdentity.birthtimeMs === movedIdentity.birthtimeMs
          && targetOwnershipIdentity.mtimeMs === movedIdentity.mtimeMs;
        if (!stillOwned) {
          try {
            await lstat(targetPath);
            throw conflict("exclusive publication rollback target is occupied");
          } catch (targetError) {
            if (targetError?.code !== "ENOENT") throw targetError;
          }
          await fs.rename(privateTarget, targetPath);
          await syncDirectory(path.dirname(targetPath));
        } else {
          await unlink(privateTarget);
          await syncDirectory(path.dirname(privateTarget));
          retracted = true;
        }
      } catch (cleanupError) {
        if (cleanupError?.code === "ENOENT") retracted = true;
        else error.retractionError = cleanupError;
      }
      if (!retracted) {
        const rollbackConflict = conflict(
          "exclusive publication failed and its exact target could not be retracted",
        );
        rollbackConflict.cause = error;
        throw rollbackConflict;
      }
    }
    throw error;
  }
};
