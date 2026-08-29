import { constants as fsConstants } from "node:fs";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import {
  assertSafeOutputPath,
  readValidatedPngInfo,
} from "./pipeline_runtime.mjs";
import { syncDirectoryBestEffort } from "./pipeline-runtime/runtime-core.mjs";

const snapshotsMatch = (left, right) => (
  left?.sha256 === right?.sha256
  && left?.size === right?.size
  && left?.width === right?.width
  && left?.height === right?.height
);

const PUBLICATION_ID_PATTERN = /^(?:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}|img-[a-f0-9]{64})$/u;

export const imagegenPublicationCandidateToken = (publicationId) => {
  if (typeof publicationId !== "string" || !PUBLICATION_ID_PATTERN.test(publicationId)) {
    throw new TypeError("ImageGen publicationId must be a claim UUID or immutable imageId");
  }
  return crypto.createHash("sha256").update(publicationId, "utf8").digest("hex").slice(0, 32);
};

const fileIdentity = (info) => Object.freeze({
  dev: info.dev,
  ino: info.ino,
  size: info.size,
  birthtimeMs: info.birthtimeMs,
  ctimeMs: info.ctimeMs,
  mtimeMs: info.mtimeMs,
});

const identitiesMatch = (left, right) => (
  left?.dev === right?.dev
  && left?.ino === right?.ino
  && left?.size === right?.size
  && left?.birthtimeMs === right?.birthtimeMs
  && left?.ctimeMs === right?.ctimeMs
  && left?.mtimeMs === right?.mtimeMs
);

// Creating a hard link legitimately changes ctime because the inode link count
// changes. Every other prepared identity field must remain stable, and the
// linked bytes are hashed below before the publication is accepted.
const preparedIdentitySurvivesHardLink = (prepared, linked) => (
  prepared?.dev === linked?.dev
  && prepared?.ino === linked?.ino
  && prepared?.size === linked?.size
  && prepared?.birthtimeMs === linked?.birthtimeMs
  && prepared?.mtimeMs === linked?.mtimeMs
);

const readRegularFileIdentity = async (target, label) => {
  const info = await fs.lstat(target);
  if (!info.isFile() || info.isSymbolicLink()) {
    const error = new Error(`${label}不是安全普通文件`);
    error.code = "IMAGEGEN_FORMAL_OUTPUT_CONFLICT";
    error.reasonCode = "FORMAL_OUTPUT_HASH_CONFLICT";
    throw error;
  }
  return fileIdentity(info);
};

const formalOutputConflict = (message) => {
  const error = new Error(message);
  error.code = "IMAGEGEN_FORMAL_OUTPUT_CONFLICT";
  error.reasonCode = "FORMAL_OUTPUT_HASH_CONFLICT";
  return error;
};

const readStablePublicationCandidate = async ({
  outputRoot,
  temporaryPath,
}) => {
  await assertSafeOutputPath(outputRoot, temporaryPath, { targetMayBeMissing: false });
  const before = await readRegularFileIdentity(
    temporaryPath,
    "ImageGen 正式输出候选",
  );
  let handle;
  try {
    handle = await fs.open(temporaryPath, "r+");
    await handle.sync();
  } finally {
    await handle?.close().catch(() => {});
  }
  let snapshot;
  let after;
  try {
    snapshot = await readValidatedPngInfo(temporaryPath);
    after = await readRegularFileIdentity(
      temporaryPath,
      "ImageGen 正式输出候选",
    );
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw formalOutputConflict("同一 ImageGen claim 的正式输出候选在校验期间消失");
    }
    throw error;
  }
  await assertSafeOutputPath(outputRoot, temporaryPath, { targetMayBeMissing: false });
  if (!identitiesMatch(before, after)) {
    throw formalOutputConflict("同一 ImageGen claim 的正式输出候选在校验期间发生变化");
  }
  return Object.freeze({
    snapshot: snapshot === null ? null : Object.freeze(snapshot),
    identity: after,
  });
};

const readStableFormalOutput = async ({ outputRoot, outputPath, expected }) => {
  let before;
  try {
    await assertSafeOutputPath(outputRoot, outputPath, { targetMayBeMissing: false });
    before = await readRegularFileIdentity(outputPath, "最终输出冲突目标");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  const snapshot = await readValidatedPngInfo(outputPath);
  let after;
  try {
    after = await readRegularFileIdentity(outputPath, "最终输出冲突目标");
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw formalOutputConflict("最终输出在哈希校验期间消失");
    }
    throw error;
  }
  await assertSafeOutputPath(outputRoot, outputPath, { targetMayBeMissing: false });
  if (!identitiesMatch(before, after)) {
    throw formalOutputConflict("最终输出在哈希校验期间发生变化");
  }
  if (!snapshot || !snapshotsMatch(snapshot, expected)) {
    throw formalOutputConflict("最终输出已存在但哈希不属于当前 ImageGen claim，禁止覆盖");
  }
  return Object.freeze({ identity: after, snapshot: Object.freeze(snapshot) });
};

const assertFormalOutputUnpublished = async ({ outputRoot, outputPath }) => {
  await assertSafeOutputPath(outputRoot, outputPath, { targetMayBeMissing: true });
  try {
    await fs.lstat(outputPath);
    throw formalOutputConflict("最终输出已被并发发布，禁止清理旧 claim 候选");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
};

const unlinkPublicationCandidateAnchored = async ({
  outputRoot,
  temporaryPath,
  expectedIdentity,
  syncDirectory = syncDirectoryBestEffort,
  maybeFault = () => {},
  faultStage = "before_candidate_unlink",
  missingAllowed = false,
}) => {
  if (typeof syncDirectory !== "function" || typeof maybeFault !== "function") {
    throw new TypeError("ImageGen candidate cleanup dependencies must be functions");
  }
  try {
    await assertSafeOutputPath(outputRoot, temporaryPath, { targetMayBeMissing: false });
  } catch (error) {
    if (error?.code === "ENOENT" && missingAllowed) return false;
    throw error;
  }
  await maybeFault(faultStage, Object.freeze({
    temporaryPath,
    expectedIdentity,
  }));
  let current;
  try {
    await assertSafeOutputPath(outputRoot, temporaryPath, { targetMayBeMissing: false });
    current = await readRegularFileIdentity(temporaryPath, "ImageGen 正式输出候选");
  } catch (error) {
    if (error?.code === "ENOENT" && missingAllowed) return false;
    if (error?.code === "ENOENT") {
      throw formalOutputConflict("同一 ImageGen claim 的正式输出候选在清理前消失");
    }
    throw error;
  }
  if (!identitiesMatch(current, expectedIdentity)) {
    throw formalOutputConflict("同一 ImageGen claim 的正式输出候选在清理前发生变化");
  }
  await fs.unlink(temporaryPath);
  await syncDirectory(path.dirname(temporaryPath));
  return true;
};

const discardExpectedPublicationCandidate = async ({
  outputRoot,
  temporaryPath,
  expected,
  syncDirectory = syncDirectoryBestEffort,
}) => {
  let candidate;
  try {
    candidate = await readStablePublicationCandidate({ outputRoot, temporaryPath });
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
  if (candidate.snapshot === null) {
    throw formalOutputConflict("正式输出已存在时发现不完整的同 claim 发布候选，禁止自动删除");
  }
  if (!snapshotsMatch(candidate.snapshot, expected)) {
    throw formalOutputConflict("同一 ImageGen claim 的完整发布候选哈希冲突，禁止删除或覆盖");
  }
  return unlinkPublicationCandidateAnchored({
    outputRoot,
    temporaryPath,
    expectedIdentity: candidate.identity,
    syncDirectory,
  });
};

const retractExclusivePublicationLink = async ({
  outputRoot,
  outputPath,
  linkedTargetIdentity,
  syncDirectory,
}) => {
  if (!linkedTargetIdentity) return false;
  let targetInfo;
  try {
    await assertSafeOutputPath(outputRoot, outputPath, { targetMayBeMissing: false });
    targetInfo = await fs.lstat(outputPath);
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
  await fs.unlink(outputPath);
  await syncDirectory(path.dirname(outputPath));
  return true;
};

export const stageImagegenOutput = async ({
  cacheRoot,
  claimRoot,
  generatedPath,
}) => {
  await assertSafeOutputPath(cacheRoot, claimRoot);
  await fs.mkdir(claimRoot, { recursive: true });
  await assertSafeOutputPath(cacheRoot, claimRoot);
  const stagedPath = path.join(claimRoot, "generated-output.png");
  await assertSafeOutputPath(claimRoot, stagedPath);
  try {
    await fs.copyFile(generatedPath, stagedPath, fsConstants.COPYFILE_EXCL);
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  const [generated, staged] = await Promise.all([
    readValidatedPngInfo(generatedPath),
    readValidatedPngInfo(stagedPath),
  ]);
  if (!generated || !staged || !snapshotsMatch(generated, staged)) {
    const error = new Error("ImageGen 暂存输出与返回的完整 PNG 不一致");
    error.code = !generated || !staged
      ? "IMAGEGEN_OUTPUT_NOT_FLUSHED"
      : "IMAGEGEN_OUTPUT_CONFLICT";
    throw error;
  }
  return Object.freeze({ path: stagedPath, snapshot: Object.freeze(staged) });
};

export const installStagedImagegenOutput = async ({
  outputRoot,
  outputPath,
  stagedPath,
  expected,
  replaceInvalid = false,
}) => {
  const staged = await readValidatedPngInfo(stagedPath);
  if (!staged || !snapshotsMatch(staged, expected)) {
    throw new Error("ImageGen claim 暂存输出已变化");
  }
  await assertSafeOutputPath(outputRoot, outputPath, { targetMayBeMissing: true });
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await assertSafeOutputPath(outputRoot, outputPath, { targetMayBeMissing: true });
  let copyCollision = false;
  try {
    await fs.copyFile(stagedPath, outputPath, fsConstants.COPYFILE_EXCL);
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    copyCollision = true;
  }
  let installed = await readValidatedPngInfo(outputPath);
  if (!installed && copyCollision && replaceInvalid) {
    const before = await fs.lstat(outputPath);
    if (!before.isFile() || before.isSymbolicLink()) {
      throw new Error("最终输出冲突目标不是安全普通文件");
    }
    const becameValid = await readValidatedPngInfo(outputPath);
    const current = await fs.lstat(outputPath);
    if (becameValid
      || !current.isFile()
      || current.isSymbolicLink()
      || current.dev !== before.dev
      || current.ino !== before.ino
      || current.size !== before.size
      || current.mtimeMs !== before.mtimeMs) {
      throw new Error("无效最终输出在校验期间发生变化，禁止替换");
    }
    await fs.unlink(outputPath);
    await fs.copyFile(stagedPath, outputPath, fsConstants.COPYFILE_EXCL);
    installed = await readValidatedPngInfo(outputPath);
  }
  if (!installed || !snapshotsMatch(installed, staged)) {
    throw new Error("最终输出已存在但不属于当前 ImageGen claim");
  }
  return Object.freeze(installed);
};

/**
 * Prepare the expensive part of formal-output publication without exposing a
 * project-visible output. The validated candidate lives beside the final
 * target so the integrity-gated commit can use an exclusive hard link rather
 * than copying or hashing a PNG while it holds the project gate.
 */
export const prepareStagedImagegenOutputInstall = async ({
  outputRoot,
  outputPath,
  stagedPath,
  expected,
  publicationId,
  syncCandidateDirectory = syncDirectoryBestEffort,
}) => {
  if (typeof syncCandidateDirectory !== "function") {
    throw new TypeError("ImageGen candidate directory sync must be a function");
  }
  const publicationToken = imagegenPublicationCandidateToken(publicationId);
  const staged = await readValidatedPngInfo(stagedPath);
  if (!staged || !snapshotsMatch(staged, expected)) {
    throw new Error("ImageGen claim 暂存输出已变化");
  }
  await assertSafeOutputPath(outputRoot, outputPath, { targetMayBeMissing: true });
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await assertSafeOutputPath(outputRoot, outputPath, { targetMayBeMissing: true });
  const temporaryPath = path.join(
    path.dirname(outputPath),
    `.${path.basename(outputPath)}.${publicationToken}.publish.tmp`,
  );
  await assertSafeOutputPath(outputRoot, temporaryPath, { targetMayBeMissing: true });

  let existing = await readStableFormalOutput({ outputRoot, outputPath, expected: staged });

  if (existing !== null) {
    await discardExpectedPublicationCandidate({
      outputRoot,
      temporaryPath,
      expected: staged,
    });
    existing = await readStableFormalOutput({ outputRoot, outputPath, expected: staged });
    if (existing === null) {
      throw formalOutputConflict("最终输出在清理旧候选后消失");
    }
    return Object.freeze({
      outputRoot,
      outputPath,
      temporaryPath: null,
      temporaryIdentity: null,
      existing,
      snapshot: existing.snapshot,
      publicationSourcePath: outputPath,
      publicationId,
    });
  }

  let candidate;
  try {
    await fs.copyFile(stagedPath, temporaryPath, fsConstants.COPYFILE_EXCL);
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  candidate = await readStablePublicationCandidate({ outputRoot, temporaryPath });
  await syncCandidateDirectory(path.dirname(temporaryPath));
  if (candidate.snapshot === null) {
    await assertFormalOutputUnpublished({ outputRoot, outputPath });
    await unlinkPublicationCandidateAnchored({
      outputRoot,
      temporaryPath,
      expectedIdentity: candidate.identity,
    });
    try {
      await fs.copyFile(stagedPath, temporaryPath, fsConstants.COPYFILE_EXCL);
    } catch (error) {
      if (error?.code === "EEXIST") {
        throw formalOutputConflict("同 claim 发布候选清理后被并发占用");
      }
      throw error;
    }
    candidate = await readStablePublicationCandidate({ outputRoot, temporaryPath });
    await syncCandidateDirectory(path.dirname(temporaryPath));
  }
  if (candidate.snapshot === null) {
    throw formalOutputConflict("同一 ImageGen claim 的正式输出候选不是完整 PNG");
  }
  if (!snapshotsMatch(candidate.snapshot, staged)) {
    throw formalOutputConflict("同一 ImageGen claim 的完整发布候选哈希冲突，禁止删除或覆盖");
  }
  return Object.freeze({
    outputRoot,
    outputPath,
    temporaryPath,
    temporaryIdentity: candidate.identity,
    existing: null,
    snapshot: candidate.snapshot,
    publicationSourcePath: temporaryPath,
    publicationId,
  });
};

export const assertPreparedImagegenOutputMayPublish = async (prepared) => {
  if (!prepared || typeof prepared !== "object") {
    throw new TypeError("prepared ImageGen output publication is required");
  }
  const { outputRoot, outputPath, existing, temporaryPath, temporaryIdentity } = prepared;
  await assertSafeOutputPath(outputRoot, outputPath, { targetMayBeMissing: true });
  if (existing !== null) {
    let current;
    try {
      current = await readRegularFileIdentity(outputPath, "最终输出冲突目标");
    } catch (error) {
      if (error?.code === "ENOENT") {
        throw formalOutputConflict("最终输出在正式提交前消失，禁止采用过期预检结果");
      }
      throw error;
    }
    if (!identitiesMatch(current, existing.identity)) {
      throw formalOutputConflict("最终输出在正式提交前发生变化，禁止覆盖");
    }
    return true;
  }

  try {
    await fs.lstat(outputPath);
    throw formalOutputConflict("最终输出在正式提交前被其他结果占用，禁止覆盖");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  await assertSafeOutputPath(outputRoot, temporaryPath, { targetMayBeMissing: false });
  const currentCandidate = await readRegularFileIdentity(
    temporaryPath,
    "ImageGen 正式输出候选",
  );
  if (!identitiesMatch(currentCandidate, temporaryIdentity)) {
    throw formalOutputConflict("ImageGen 正式输出候选在正式提交前发生变化");
  }
  return true;
};

/** Commit only the small, exclusive namespace mutation prepared above. */
export const installPreparedImagegenOutput = async (prepared, {
  syncDirectory = syncDirectoryBestEffort,
  linkFile = fs.link,
  maybeFault = () => {},
} = {}) => {
  if (typeof syncDirectory !== "function" || typeof linkFile !== "function"
    || typeof maybeFault !== "function") {
    throw new TypeError("ImageGen output publication dependencies must be functions");
  }
  await assertPreparedImagegenOutputMayPublish(prepared);
  const {
    outputRoot,
    outputPath,
    existing,
    temporaryPath,
    temporaryIdentity,
    snapshot: expected,
  } = prepared;
  if (existing !== null) {
    const identity = await readRegularFileIdentity(outputPath, "最终输出冲突目标");
    if (!identitiesMatch(identity, existing.identity)) {
      throw formalOutputConflict("最终输出在正式提交期间发生身份变化");
    }
    return existing.snapshot;
  }
  let linked = false;
  let linkedSourceIdentity = null;
  let linkedTargetIdentity = null;
  try {
    await linkFile(temporaryPath, outputPath);
    linked = true;
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw formalOutputConflict("最终输出发生并发冲突，禁止覆盖");
    }
    throw error;
  }
  try {
    await assertSafeOutputPath(outputRoot, outputPath, { targetMayBeMissing: false });
    const linkedTarget = await fs.lstat(outputPath);
    const capturedTargetIdentity = fileIdentity(linkedTarget);
    if (!linkedTarget.isFile() || linkedTarget.isSymbolicLink()) {
      throw formalOutputConflict("正式输出独占链接未绑定准备阶段候选身份");
    }
    // A target that still carries the prepared identity is already a safe
    // rollback token if the source alias disappears before we can inspect it.
    if (preparedIdentitySurvivesHardLink(temporaryIdentity, capturedTargetIdentity)) {
      linkedTargetIdentity = capturedTargetIdentity;
    }
    await assertSafeOutputPath(outputRoot, temporaryPath, { targetMayBeMissing: false });
    const linkedSource = await fs.lstat(temporaryPath);
    linkedSourceIdentity = fileIdentity(linkedSource);
    if (linkedSource.isFile() && !linkedSource.isSymbolicLink()
      && identitiesMatch(linkedSourceIdentity, capturedTargetIdentity)) {
      // link(2) returned successfully and both names still identify the same
      // inode.  Capture ownership even when the source was swapped inside the
      // link window so the bad link can be retracted without touching peers.
      linkedTargetIdentity = capturedTargetIdentity;
    }
    if (!linkedSource.isFile() || linkedSource.isSymbolicLink()
      || !identitiesMatch(linkedSourceIdentity, capturedTargetIdentity)
      || !preparedIdentitySurvivesHardLink(temporaryIdentity, linkedSourceIdentity)
      || !preparedIdentitySurvivesHardLink(temporaryIdentity, capturedTargetIdentity)) {
      throw formalOutputConflict("正式输出原子安装后的文件身份不一致");
    }
    await maybeFault("after_link_identity", Object.freeze({
      temporaryPath,
      outputPath,
      linkedSourceIdentity,
      linkedTargetIdentity,
    }));
    await unlinkPublicationCandidateAnchored({
      outputRoot,
      temporaryPath,
      expectedIdentity: linkedSourceIdentity,
      syncDirectory,
      maybeFault,
      faultStage: "before_candidate_unlink",
    });
    await maybeFault("after_candidate_unlink", Object.freeze({
      temporaryPath,
      outputPath,
      linkedSourceIdentity,
      linkedTargetIdentity,
    }));
    await assertSafeOutputPath(outputRoot, outputPath, { targetMayBeMissing: false });
    const beforeHash = await readRegularFileIdentity(outputPath, "ImageGen 正式输出");
    if (!preparedIdentitySurvivesHardLink(linkedTargetIdentity, beforeHash)) {
      throw formalOutputConflict("正式输出在候选清理后发生身份变化");
    }
    const installed = await readValidatedPngInfo(outputPath);
    await maybeFault("after_published_hash", Object.freeze({
      temporaryPath,
      outputPath,
      linkedSourceIdentity,
      linkedTargetIdentity,
      beforeHash,
      snapshot: installed === null ? null : Object.freeze(installed),
    }));
    const afterHash = await readRegularFileIdentity(outputPath, "ImageGen 正式输出");
    await assertSafeOutputPath(outputRoot, outputPath, { targetMayBeMissing: false });
    if (!installed || !snapshotsMatch(installed, expected)
      || !identitiesMatch(beforeHash, afterHash)) {
      throw formalOutputConflict("正式输出原子安装后的 PNG 指纹不一致");
    }
    return Object.freeze(installed);
  } catch (error) {
    if (linked) {
      let retracted = false;
      try {
        retracted = await retractExclusivePublicationLink({
          outputRoot,
          outputPath,
          linkedTargetIdentity,
          syncDirectory,
        });
      } catch (cleanupError) {
        error.retractionError = cleanupError;
      }
      if (!retracted) {
        const conflict = formalOutputConflict("正式输出校验失败且无法安全撤销本次独占链接");
        conflict.cause = error;
        throw conflict;
      }
    }
    throw error;
  }
};

export const discardPreparedImagegenOutput = async (prepared, {
  syncDirectory = syncDirectoryBestEffort,
  maybeFault = () => {},
} = {}) => {
  if (prepared?.temporaryPath) {
    await unlinkPublicationCandidateAnchored({
      outputRoot: prepared.outputRoot,
      temporaryPath: prepared.temporaryPath,
      expectedIdentity: prepared.temporaryIdentity,
      syncDirectory,
      maybeFault,
      faultStage: "before_discard_candidate_unlink",
      missingAllowed: true,
    });
  }
};
