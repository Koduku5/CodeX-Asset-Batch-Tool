import crypto from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { assertSafeOutputPath, readValidatedPngInfo } from "../pipeline_runtime.mjs";
import { imagegenPublicationCandidateToken } from "../imagegen-output-staging.mjs";
import { resolveGalleryBlobPath } from "./paths.mjs";

const INSTALL_LOCK_STALE_MS = 5 * 60 * 1000;
const INSTALL_LOCK_ATTEMPTS = 1_200;

const snapshotsMatch = (actual, expected) => Boolean(
  actual
    && actual.sha256 === expected.sha256
    && actual.size === expected.size
    && actual.width === expected.width
    && actual.height === expected.height
);

const blobConflict = (message) => {
  const error = new Error(message);
  error.code = "GALLERY_BLOB_INTEGRITY_CONFLICT";
  error.reasonCode = "GALLERY_RECEIPT_CONFLICT";
  return error;
};

const readExistingBlob = async (
  paths,
  target,
  expected,
  { maybeFault = () => {} } = {},
) => {
  if (typeof maybeFault !== "function") {
    throw new TypeError("Gallery blob maybeFault must be a function");
  }
  let before;
  try {
    before = await fs.lstat(target.absolute);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (!before.isFile() || before.isSymbolicLink()) {
    throw blobConflict(`图库不可变 blob 不是安全普通文件：${target.relative}`);
  }
  await assertSafeOutputPath(paths.galleryBlobRoot, target.absolute, {
    targetMayBeMissing: false,
  });
  const snapshot = await readValidatedPngInfo(target.absolute);
  if (!snapshotsMatch(snapshot, expected)) {
    throw blobConflict(`图库不可变 blob 已存在但内容与回执不一致：${target.relative}`);
  }
  const beforeIdentity = fileIdentity(before);
  await maybeFault("after_existing_blob_hash", Object.freeze({
    target,
    snapshot: Object.freeze(snapshot),
    identity: beforeIdentity,
  }));
  let after;
  try {
    after = await fs.lstat(target.absolute);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw blobConflict(`图库不可变 blob 在锁外校验期间消失：${target.relative}`);
    }
    throw error;
  }
  await assertSafeOutputPath(paths.galleryBlobRoot, target.absolute, {
    targetMayBeMissing: false,
  });
  const identity = fileIdentity(after);
  if (!after.isFile() || after.isSymbolicLink()
    || !sameFileIdentity(beforeIdentity, identity)) {
    throw blobConflict(`图库不可变 blob 在锁外校验期间发生变化：${target.relative}`);
  }
  return Object.freeze({ identity, snapshot: Object.freeze(snapshot) });
};

const ensureBlobParent = async (paths, target) => {
  const galleryOwnerRoot = path.dirname(paths.galleryRoot);
  for (const [root, directory] of [
    [paths.skillRoot, galleryOwnerRoot],
    [galleryOwnerRoot, paths.galleryRoot],
    [paths.galleryRoot, paths.galleryBlobRoot],
    [paths.galleryBlobRoot, path.dirname(target.absolute)],
  ]) {
    await assertSafeOutputPath(root, directory);
    await fs.mkdir(directory, { recursive: true });
    await assertSafeOutputPath(root, directory, { targetMayBeMissing: false });
    const info = await fs.lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error(`图库 blob 目录不安全：${directory}`);
    }
  }
};

const acquireInstallLock = async (paths, target, expected) => {
  const lockPath = `${target.absolute}.install.lock`;
  for (let attempt = 0; attempt < INSTALL_LOCK_ATTEMPTS; attempt += 1) {
    if (await readExistingBlob(paths, target, expected)) return { acquired: false, lockPath };
    try {
      await fs.mkdir(lockPath);
      await assertSafeOutputPath(paths.galleryBlobRoot, lockPath, { targetMayBeMissing: false });
      return { acquired: true, lockPath };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    let lockInfo;
    try {
      lockInfo = await fs.lstat(lockPath);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    if (!lockInfo.isDirectory() || lockInfo.isSymbolicLink()) {
      throw new Error(`图库 blob 安装锁不安全：${lockPath}`);
    }
    if (Date.now() - lockInfo.mtimeMs > INSTALL_LOCK_STALE_MS) {
      try {
        await fs.rmdir(lockPath);
        continue;
      } catch (error) {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error?.code)) throw error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`图库 blob 正由另一个进程安装，请稍后重试：${target.relative}`);
};

const syncDirectoryBestEffort = async (directory) => {
  let handle;
  try {
    handle = await fs.open(directory, "r");
    await handle.sync();
  } catch (error) {
    if (!['EINVAL', 'EPERM', 'EACCES', 'ENOTSUP'].includes(error?.code)) throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
};

const fileIdentity = (info) => Object.freeze({
  dev: info.dev,
  ino: info.ino,
  size: info.size,
  birthtimeMs: info.birthtimeMs,
  ctimeMs: info.ctimeMs,
  mtimeMs: info.mtimeMs,
});

const sameFileIdentity = (left, right) => (
  left?.dev === right?.dev
  && left?.ino === right?.ino
  && left?.size === right?.size
  && left?.birthtimeMs === right?.birthtimeMs
  && left?.ctimeMs === right?.ctimeMs
  && left?.mtimeMs === right?.mtimeMs
);

const preparedIdentitySurvivesHardLink = (prepared, linked) => (
  prepared?.dev === linked?.dev
  && prepared?.ino === linked?.ino
  && prepared?.size === linked?.size
  && prepared?.birthtimeMs === linked?.birthtimeMs
  && prepared?.mtimeMs === linked?.mtimeMs
);

const readStableBlobCandidate = async ({ paths, temporaryPath }) => {
  await assertSafeOutputPath(paths.galleryBlobRoot, temporaryPath, {
    targetMayBeMissing: false,
  });
  const beforeInfo = await fs.lstat(temporaryPath);
  if (!beforeInfo.isFile() || beforeInfo.isSymbolicLink()) {
    throw blobConflict("图库 blob 发布候选不是安全普通文件");
  }
  const before = fileIdentity(beforeInfo);
  let handle;
  try {
    handle = await fs.open(temporaryPath, "r+");
    await handle.sync();
  } finally {
    await handle?.close().catch(() => {});
  }
  let snapshot;
  let afterInfo;
  try {
    snapshot = await readValidatedPngInfo(temporaryPath);
    afterInfo = await fs.lstat(temporaryPath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw blobConflict("同一 Gallery operation 的 blob 发布候选在校验期间消失");
    }
    throw error;
  }
  const after = fileIdentity(afterInfo);
  await assertSafeOutputPath(paths.galleryBlobRoot, temporaryPath, {
    targetMayBeMissing: false,
  });
  if (!afterInfo.isFile() || afterInfo.isSymbolicLink()
    || !sameFileIdentity(before, after)) {
    throw blobConflict("同一 Gallery operation 的 blob 发布候选在校验期间发生变化");
  }
  return Object.freeze({
    snapshot: snapshot === null ? null : Object.freeze(snapshot),
    identity: after,
  });
};

const assertGalleryBlobUnpublished = async ({ paths, target }) => {
  await assertSafeOutputPath(paths.galleryBlobRoot, target.absolute, {
    targetMayBeMissing: true,
  });
  try {
    await fs.lstat(target.absolute);
    throw blobConflict("图库不可变 blob 已被并发发布，禁止清理旧 operation 候选");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
};

const unlinkBlobCandidateAnchored = async ({
  paths,
  temporaryPath,
  expectedIdentity,
  syncDirectory = syncDirectoryBestEffort,
  maybeFault = () => {},
  faultStage = "before_candidate_unlink",
  missingAllowed = false,
}) => {
  if (typeof syncDirectory !== "function" || typeof maybeFault !== "function") {
    throw new TypeError("Gallery blob candidate cleanup dependencies must be functions");
  }
  try {
    await assertSafeOutputPath(paths.galleryBlobRoot, temporaryPath, {
      targetMayBeMissing: false,
    });
  } catch (error) {
    if (error?.code === "ENOENT" && missingAllowed) return false;
    throw error;
  }
  await maybeFault(faultStage, Object.freeze({ temporaryPath, expectedIdentity }));
  let currentInfo;
  try {
    await assertSafeOutputPath(paths.galleryBlobRoot, temporaryPath, {
      targetMayBeMissing: false,
    });
    currentInfo = await fs.lstat(temporaryPath);
  } catch (error) {
    if (error?.code === "ENOENT" && missingAllowed) return false;
    if (error?.code === "ENOENT") {
      throw blobConflict("同一 Gallery operation 的 blob 发布候选在清理前消失");
    }
    throw error;
  }
  if (!currentInfo.isFile() || currentInfo.isSymbolicLink()
    || !sameFileIdentity(fileIdentity(currentInfo), expectedIdentity)) {
    throw blobConflict("同一 Gallery operation 的 blob 发布候选在清理前发生变化");
  }
  await fs.unlink(temporaryPath);
  await syncDirectory(path.dirname(temporaryPath));
  return true;
};

const discardExpectedBlobCandidate = async ({
  paths,
  temporaryPath,
  expected,
  syncDirectory = syncDirectoryBestEffort,
}) => {
  let candidate;
  try {
    candidate = await readStableBlobCandidate({ paths, temporaryPath });
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
  if (candidate.snapshot === null) {
    throw blobConflict("正式 blob 已存在时发现不完整的同 operation 发布候选，禁止自动删除");
  }
  if (!snapshotsMatch(candidate.snapshot, expected)) {
    throw blobConflict("同一 Gallery operation 的完整 blob 候选哈希冲突，禁止删除或覆盖");
  }
  return unlinkBlobCandidateAnchored({
    paths,
    temporaryPath,
    expectedIdentity: candidate.identity,
    syncDirectory,
  });
};

const retractExclusiveBlobLink = async ({
  paths,
  target,
  linkedTargetIdentity,
  syncDirectory,
}) => {
  if (!linkedTargetIdentity) return false;
  let targetInfo;
  try {
    await assertSafeOutputPath(paths.galleryBlobRoot, target.absolute, {
      targetMayBeMissing: false,
    });
    targetInfo = await fs.lstat(target.absolute);
  } catch (error) {
    if (error?.code === "ENOENT") return true;
    throw error;
  }
  if (!targetInfo.isFile() || targetInfo.isSymbolicLink()) {
    return false;
  }
  const currentTargetIdentity = fileIdentity(targetInfo);
  if (!preparedIdentitySurvivesHardLink(linkedTargetIdentity, currentTargetIdentity)) {
    return false;
  }
  await fs.unlink(target.absolute);
  await syncDirectory(path.dirname(target.absolute));
  return true;
};

/** Prepare a hidden, verified blob candidate without publishing its hash path. */
export const prepareGalleryBlob = async ({
  paths,
  sourcePath,
  expected,
  publicationId,
  maybeFault = () => {},
  syncCandidateDirectory = syncDirectoryBestEffort,
}) => {
  if (typeof syncCandidateDirectory !== "function") {
    throw new TypeError("Gallery blob candidate directory sync must be a function");
  }
  const publicationToken = imagegenPublicationCandidateToken(publicationId);
  const target = resolveGalleryBlobPath(paths, expected.sha256);
  const targetDirectory = path.dirname(target.absolute);
  const temporaryPath = path.join(
    targetDirectory,
    `.${expected.sha256}.${publicationToken}.publish.tmp`,
  );
  await ensureBlobParent(paths, target);
  await assertSafeOutputPath(paths.galleryBlobRoot, temporaryPath, {
    targetMayBeMissing: true,
  });
  const existing = await readExistingBlob(paths, target, expected, { maybeFault });
  if (existing) {
    await discardExpectedBlobCandidate({ paths, temporaryPath, expected });
    const refreshedExisting = await readExistingBlob(paths, target, expected);
    if (refreshedExisting === null) {
      throw blobConflict("图库不可变 blob 在清理旧候选后消失");
    }
    return Object.freeze({
      paths,
      target,
      expected: Object.freeze({ ...expected }),
      existing: refreshedExisting,
      temporaryPath: null,
      temporaryIdentity: null,
      publicationId,
    });
  }

  await assertSafeOutputPath(paths.imageOutputRoot, sourcePath, { targetMayBeMissing: false });
  const sourceSnapshot = await readValidatedPngInfo(sourcePath);
  if (!snapshotsMatch(sourceSnapshot, expected)) {
    throw new Error("图库 blob 源图与回执文件指纹不一致");
  }
  try {
    await fs.copyFile(sourcePath, temporaryPath, fsConstants.COPYFILE_EXCL);
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  let candidate = await readStableBlobCandidate({ paths, temporaryPath });
  await syncCandidateDirectory(path.dirname(temporaryPath));
  if (candidate.snapshot === null) {
    await assertGalleryBlobUnpublished({ paths, target });
    await unlinkBlobCandidateAnchored({
      paths,
      temporaryPath,
      expectedIdentity: candidate.identity,
    });
    try {
      await fs.copyFile(sourcePath, temporaryPath, fsConstants.COPYFILE_EXCL);
    } catch (error) {
      if (error?.code === "EEXIST") {
        throw blobConflict("同 operation 的 blob 候选清理后被并发占用");
      }
      throw error;
    }
    candidate = await readStableBlobCandidate({ paths, temporaryPath });
    await syncCandidateDirectory(path.dirname(temporaryPath));
  }
  if (candidate.snapshot === null) {
    throw blobConflict("同一 Gallery operation 的 blob 发布候选不是完整 PNG");
  }
  if (!snapshotsMatch(candidate.snapshot, expected)) {
    throw blobConflict("同一 Gallery operation 的完整 blob 候选哈希冲突，禁止删除或覆盖");
  }
  return Object.freeze({
    paths,
    target,
    expected: Object.freeze({ ...expected }),
    existing: null,
    temporaryPath,
    temporaryIdentity: candidate.identity,
    publicationId,
  });
};

export const assertPreparedGalleryBlobMayPublish = async (prepared) => {
  if (!prepared || typeof prepared !== "object") {
    throw new TypeError("prepared Gallery blob publication is invalid");
  }
  const { paths, target, existing, temporaryPath, temporaryIdentity } = prepared;
  if (existing !== null) {
    let info;
    try {
      info = await fs.lstat(target.absolute);
    } catch (error) {
      if (error?.code === "ENOENT") {
        throw blobConflict("图库不可变 blob 在正式提交前消失");
      }
      throw error;
    }
    await assertSafeOutputPath(paths.galleryBlobRoot, target.absolute, {
      targetMayBeMissing: false,
    });
    if (!info.isFile() || info.isSymbolicLink()
      || !sameFileIdentity(fileIdentity(info), existing.identity)) {
      throw blobConflict("图库不可变 blob 在正式提交前发生变化");
    }
    return true;
  }
  await assertSafeOutputPath(paths.galleryBlobRoot, target.absolute, {
    targetMayBeMissing: true,
  });
  try {
    await fs.lstat(target.absolute);
    throw blobConflict("图库不可变 blob 在正式提交前发生并发占用");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  await assertSafeOutputPath(paths.galleryBlobRoot, temporaryPath, {
    targetMayBeMissing: false,
  });
  const sourceInfo = await fs.lstat(temporaryPath);
  if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink()
    || !sameFileIdentity(fileIdentity(sourceInfo), temporaryIdentity)) {
    throw blobConflict("图库 blob 发布候选在正式提交前发生变化");
  }
  return true;
};

/** Publish a prepared blob using only identity checks and an exclusive link. */
export const installPreparedGalleryBlob = async (prepared, {
  syncDirectory = syncDirectoryBestEffort,
  linkFile = fs.link,
  maybeFault = () => {},
} = {}) => {
  if (typeof syncDirectory !== "function" || typeof linkFile !== "function"
    || typeof maybeFault !== "function") {
    throw new TypeError("Gallery blob publication dependencies must be functions");
  }
  await assertPreparedGalleryBlobMayPublish(prepared);
  const {
    paths,
    target,
    existing,
    temporaryPath,
    temporaryIdentity,
    expected,
  } = prepared;
  if (existing !== null) {
    const currentInfo = await fs.lstat(target.absolute);
    if (!currentInfo.isFile() || currentInfo.isSymbolicLink()
      || !sameFileIdentity(fileIdentity(currentInfo), existing.identity)) {
      throw blobConflict("图库不可变 blob 在正式提交期间发生身份变化");
    }
    return Object.freeze({ ...target, snapshot: existing.snapshot, reused: true });
  }
  let linked = false;
  let linkedSourceIdentity = null;
  let linkedTargetIdentity = null;
  try {
    await linkFile(temporaryPath, target.absolute);
    linked = true;
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw blobConflict("图库不可变 blob 发生并发冲突");
    }
    throw error;
  }
  try {
    await assertSafeOutputPath(paths.galleryBlobRoot, target.absolute, {
      targetMayBeMissing: false,
    });
    const linkedTarget = await fs.lstat(target.absolute);
    const capturedTargetIdentity = fileIdentity(linkedTarget);
    if (!linkedTarget.isFile() || linkedTarget.isSymbolicLink()) {
      throw blobConflict("图库不可变 blob 独占链接未绑定准备阶段候选身份");
    }
    if (preparedIdentitySurvivesHardLink(temporaryIdentity, capturedTargetIdentity)) {
      linkedTargetIdentity = capturedTargetIdentity;
    }
    await assertSafeOutputPath(paths.galleryBlobRoot, temporaryPath, {
      targetMayBeMissing: false,
    });
    const linkedSource = await fs.lstat(temporaryPath);
    linkedSourceIdentity = fileIdentity(linkedSource);
    if (linkedSource.isFile() && !linkedSource.isSymbolicLink()
      && sameFileIdentity(linkedSourceIdentity, capturedTargetIdentity)) {
      linkedTargetIdentity = capturedTargetIdentity;
    }
    if (!linkedSource.isFile() || linkedSource.isSymbolicLink()
      || !sameFileIdentity(linkedSourceIdentity, capturedTargetIdentity)
      || !preparedIdentitySurvivesHardLink(temporaryIdentity, linkedSourceIdentity)
      || !preparedIdentitySurvivesHardLink(temporaryIdentity, capturedTargetIdentity)) {
      throw blobConflict("图库不可变 blob 原子安装后的文件身份不一致");
    }
    await maybeFault("after_link_identity", Object.freeze({
      temporaryPath,
      target,
      linkedSourceIdentity,
      linkedTargetIdentity,
    }));
    await unlinkBlobCandidateAnchored({
      paths,
      temporaryPath,
      expectedIdentity: linkedSourceIdentity,
      syncDirectory,
      maybeFault,
      faultStage: "before_candidate_unlink",
    });
    await maybeFault("after_candidate_unlink", Object.freeze({
      temporaryPath,
      target,
      linkedSourceIdentity,
      linkedTargetIdentity,
    }));
    await assertSafeOutputPath(paths.galleryBlobRoot, target.absolute, {
      targetMayBeMissing: false,
    });
    const beforeHashInfo = await fs.lstat(target.absolute);
    if (!beforeHashInfo.isFile() || beforeHashInfo.isSymbolicLink()) {
      throw blobConflict("图库不可变 blob 在候选清理后不是安全普通文件");
    }
    const beforeHash = fileIdentity(beforeHashInfo);
    if (!preparedIdentitySurvivesHardLink(linkedTargetIdentity, beforeHash)) {
      throw blobConflict("图库不可变 blob 在候选清理后发生身份变化");
    }
    const installed = await readValidatedPngInfo(target.absolute);
    await maybeFault("after_published_hash", Object.freeze({
      temporaryPath,
      target,
      linkedSourceIdentity,
      linkedTargetIdentity,
      beforeHash,
      snapshot: installed === null ? null : Object.freeze(installed),
    }));
    const afterHashInfo = await fs.lstat(target.absolute);
    const afterHash = fileIdentity(afterHashInfo);
    await assertSafeOutputPath(paths.galleryBlobRoot, target.absolute, {
      targetMayBeMissing: false,
    });
    if (!afterHashInfo.isFile() || afterHashInfo.isSymbolicLink()
      || !snapshotsMatch(installed, expected)
      || !sameFileIdentity(beforeHash, afterHash)) {
      throw blobConflict("图库不可变 blob 原子安装后的 PNG 指纹不一致");
    }
    return Object.freeze({ ...target, snapshot: Object.freeze(installed), reused: false });
  } catch (error) {
    if (linked) {
      let retracted = false;
      try {
        retracted = await retractExclusiveBlobLink({
          paths,
          target,
          linkedTargetIdentity,
          syncDirectory,
        });
      } catch (cleanupError) {
        error.retractionError = cleanupError;
      }
      if (!retracted) {
        const conflict = blobConflict("图库不可变 blob 校验失败且无法安全撤销本次独占链接");
        conflict.cause = error;
        throw conflict;
      }
    }
    throw error;
  }
};

export const discardPreparedGalleryBlob = async (prepared, {
  syncDirectory = syncDirectoryBestEffort,
  maybeFault = () => {},
} = {}) => {
  if (prepared?.temporaryPath) {
    await unlinkBlobCandidateAnchored({
      paths: prepared.paths,
      temporaryPath: prepared.temporaryPath,
      expectedIdentity: prepared.temporaryIdentity,
      syncDirectory,
      maybeFault,
      faultStage: "before_discard_candidate_unlink",
      missingAllowed: true,
    });
  }
};

export const installGalleryBlob = async ({
  paths,
  sourcePath,
  expected,
  syncDirectory = syncDirectoryBestEffort,
}) => {
  if (typeof syncDirectory !== "function") {
    throw new TypeError("syncDirectory must be a function");
  }
  const target = resolveGalleryBlobPath(paths, expected.sha256);
  const targetDirectory = path.dirname(target.absolute);
  await ensureBlobParent(paths, target);
  if (await readExistingBlob(paths, target, expected)) {
    await syncDirectory(targetDirectory);
    await readExistingBlob(paths, target, expected);
    return Object.freeze({ ...target, snapshot: expected, reused: true });
  }
  const lock = await acquireInstallLock(paths, target, expected);
  if (!lock.acquired) {
    await syncDirectory(targetDirectory);
    await readExistingBlob(paths, target, expected);
    return Object.freeze({ ...target, snapshot: expected, reused: true });
  }

  const temporary = path.join(
    targetDirectory,
    `.${expected.sha256}.${process.pid}.${crypto.randomUUID()}.tmp`,
  );
  let result;
  try {
    await assertSafeOutputPath(paths.imageOutputRoot, sourcePath, { targetMayBeMissing: false });
    const sourceSnapshot = await readValidatedPngInfo(sourcePath);
    if (!snapshotsMatch(sourceSnapshot, expected)) {
      throw new Error("图库 blob 源图与回执文件指纹不一致");
    }
    if (await readExistingBlob(paths, target, expected)) {
      result = Object.freeze({ ...target, snapshot: expected, reused: true });
    } else {
      await fs.copyFile(sourcePath, temporary, fsConstants.COPYFILE_EXCL);
      await assertSafeOutputPath(paths.galleryBlobRoot, temporary, { targetMayBeMissing: false });
      let handle;
      try {
        handle = await fs.open(temporary, "r+");
        await handle.sync();
      } finally {
        await handle?.close().catch(() => {});
      }
      const copiedSnapshot = await readValidatedPngInfo(temporary);
      if (!snapshotsMatch(copiedSnapshot, expected)) {
        throw new Error("图库 blob 原子副本校验失败");
      }
      if (await readExistingBlob(paths, target, expected)) {
        result = Object.freeze({ ...target, snapshot: expected, reused: true });
      } else {
        await fs.rename(temporary, target.absolute);
        await assertSafeOutputPath(paths.galleryBlobRoot, target.absolute, {
          targetMayBeMissing: false,
        });
        result = Object.freeze({ ...target, snapshot: expected, reused: false });
      }
    }
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
    await fs.rmdir(lock.lockPath).catch(() => {});
  }
  await syncDirectory(targetDirectory);
  await readExistingBlob(paths, target, expected);
  return result;
};
