import { constants as fsConstants } from "node:fs";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import {
  assertSafeOutputPath,
  readValidatedPngInfo,
} from "./pipeline_runtime.mjs";
import {
  createOwnedPublicationCandidate,
  discoverOwnedPublicationCandidates,
  installExclusivePublication,
  retireOwnedPublicationCandidate,
} from "./exclusive-publication.mjs";
import {
  captureFileIdentity as fileIdentity,
  capturedIdentitySurvivesHardLink as preparedIdentitySurvivesHardLink,
  cleanupExactNamespaceEntry,
  sameCapturedFileIdentity as identitiesMatch,
  unlinkFileExact,
} from "./exact-namespace.mjs";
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

const readRegularFileIdentity = async (target, label) => {
  const info = await fs.lstat(target, { bigint: true });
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

const unlinkPublicationCandidateAnchored = async ({
  outputRoot,
  temporaryPath,
  expectedIdentity,
  syncDirectory = syncDirectoryBestEffort,
  maybeFault = () => {},
  faultStage = "before_candidate_unlink",
  exactFaultStage = "after_candidate_identity_before_exact_unlink",
  missingAllowed = false,
  platform = process.platform,
  unlinkExact = unlinkFileExact,
}) => cleanupExactNamespaceEntry({
  root: outputRoot,
  targetPath: temporaryPath,
  expectedIdentity,
  assertSafePath: assertSafeOutputPath,
  fileIdentity,
  sameFileIdentity: identitiesMatch,
  syncDirectory,
  conflict: formalOutputConflict,
  missingMessage: "同一 ImageGen claim 的正式输出候选在清理前消失",
  changedBeforeMessage: "同一 ImageGen claim 的正式输出候选在清理前发生变化",
  changedDuringMessage: "同一 ImageGen claim 的正式输出候选在精确清理时发生变化",
  maybeFault,
  beforeIdentityFaultStage: faultStage,
  afterIdentityFaultStage: exactFaultStage,
  faultPayload: () => ({ temporaryPath, expectedIdentity }),
  missingAllowed,
  platform,
  unlinkExact,
});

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
  maybeFault = () => {},
}) => {
  if (typeof syncCandidateDirectory !== "function" || typeof maybeFault !== "function") {
    throw new TypeError("ImageGen candidate preparation dependencies must be functions");
  }
  const publicationToken = imagegenPublicationCandidateToken(publicationId);
  const staged = await readValidatedPngInfo(stagedPath);
  if (!staged || !snapshotsMatch(staged, expected)) {
    throw new Error("ImageGen claim 暂存输出已变化");
  }
  await assertSafeOutputPath(outputRoot, outputPath, { targetMayBeMissing: true });
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await assertSafeOutputPath(outputRoot, outputPath, { targetMayBeMissing: true });
  const candidateParent = path.dirname(outputPath);
  const containerPrefix = `.${path.basename(outputPath)}.${publicationToken}.publish-candidate-`;

  let existing = await readStableFormalOutput({ outputRoot, outputPath, expected: staged });
  const owned = await discoverOwnedPublicationCandidates({
    root: outputRoot,
    parentPath: candidateParent,
    containerPrefix,
    assertSafePath: assertSafeOutputPath,
    fileIdentity,
    readCandidate: (temporaryPath) => readStablePublicationCandidate({
      outputRoot,
      temporaryPath,
    }),
    snapshotsMatch,
    expected: staged,
  });
  for (const retired of owned.retired) {
    await retireOwnedPublicationCandidate({
      root: outputRoot,
      ownership: retired,
      assertSafePath: assertSafeOutputPath,
      syncDirectory: syncCandidateDirectory,
      conflict: formalOutputConflict,
      missingAllowed: true,
      maybeFault,
    });
  }

  if (existing !== null) {
    for (const candidate of owned.candidates) {
      await unlinkPublicationCandidateAnchored({
        outputRoot,
        temporaryPath: candidate.temporaryPath,
        expectedIdentity: candidate.temporaryIdentity,
        syncDirectory: syncCandidateDirectory,
        maybeFault,
        missingAllowed: true,
      });
      await retireOwnedPublicationCandidate({
        root: outputRoot,
        ownership: candidate.ownership,
        assertSafePath: assertSafeOutputPath,
        syncDirectory: syncCandidateDirectory,
        conflict: formalOutputConflict,
        missingAllowed: true,
        maybeFault,
      });
    }
    existing = await readStableFormalOutput({ outputRoot, outputPath, expected: staged });
    if (existing === null) {
      throw formalOutputConflict("最终输出在清理旧候选后消失");
    }
    return Object.freeze({
      outputRoot,
      outputPath,
      temporaryPath: null,
      temporaryIdentity: null,
      candidateOwnership: null,
      existing,
      snapshot: existing.snapshot,
      publicationSourcePath: outputPath,
      publicationId,
    });
  }

  const candidate = owned.candidates[0] ?? await createOwnedPublicationCandidate({
    root: outputRoot,
    parentPath: candidateParent,
    containerPrefix,
    sourcePath: stagedPath,
    expected: staged,
    assertSafePath: assertSafeOutputPath,
    fileIdentity,
    readCandidate: (temporaryPath) => readStablePublicationCandidate({
      outputRoot,
      temporaryPath,
    }),
    snapshotsMatch,
    syncDirectory: syncCandidateDirectory,
    conflict: formalOutputConflict,
    maybeFault,
  });
  if (owned.candidates.length > 0) await syncCandidateDirectory(candidateParent);
  return Object.freeze({
    outputRoot,
    outputPath,
    temporaryPath: candidate.temporaryPath,
    temporaryIdentity: candidate.temporaryIdentity,
    candidateOwnership: candidate.ownership,
    existing: null,
    snapshot: candidate.snapshot,
    publicationSourcePath: candidate.temporaryPath,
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
  copyFile = fs.copyFile,
  platform = process.platform,
  syncPublishedFile,
  maybeFault = () => {},
} = {}) => {
  if (typeof syncDirectory !== "function" || typeof linkFile !== "function"
    || typeof copyFile !== "function" || typeof platform !== "string"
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
    candidateOwnership,
    snapshot: expected,
  } = prepared;
  if (existing !== null) {
    const identity = await readRegularFileIdentity(outputPath, "最终输出冲突目标");
    if (!identitiesMatch(identity, existing.identity)) {
      throw formalOutputConflict("最终输出在正式提交期间发生身份变化");
    }
    return existing.snapshot;
  }
  const installed = await installExclusivePublication({
    root: outputRoot,
    sourcePath: temporaryPath,
    targetPath: outputPath,
    preparedIdentity: temporaryIdentity,
    expected,
    assertSafePath: assertSafeOutputPath,
    readSnapshot: readValidatedPngInfo,
    snapshotsMatch,
    fileIdentity,
    sameFileIdentity: identitiesMatch,
    preparedIdentitySurvivesHardLink,
    unlinkSourceAnchored: ({ sourcePath, expectedIdentity, ...options }) => (
      unlinkPublicationCandidateAnchored({
        outputRoot,
        temporaryPath: sourcePath,
        expectedIdentity,
        ...options,
        faultStage: "before_candidate_unlink",
        exactFaultStage: "after_candidate_identity_before_exact_unlink",
        platform,
      })
    ),
    retractPublishedTarget: ({ targetPath, targetIdentity, sourceMismatch }) => (
      sourceMismatch ? undefined : unlinkPublicationCandidateAnchored({
        outputRoot,
        temporaryPath: targetPath,
        expectedIdentity: targetIdentity,
        syncDirectory,
        maybeFault,
        faultStage: "before_target_retract_unlink",
        exactFaultStage: "after_target_retract_identity_before_exact_unlink",
        platform,
      })
    ),
    syncDirectory,
    conflict: formalOutputConflict,
    maybeFault,
    faultPayload: ({ sourceIdentity, targetIdentity, ...details }) => ({
      temporaryPath,
      outputPath,
      linkedSourceIdentity: sourceIdentity,
      linkedTargetIdentity: targetIdentity,
      ...details,
    }),
    platform,
    publicationMode: platform === "win32" ? "move" : "link",
    linkFile,
    copyFile,
    lstat: (target) => fs.lstat(target, { bigint: true }),
    ...(syncPublishedFile === undefined ? {} : { syncPublishedFile }),
  });
  await retireOwnedPublicationCandidate({
    root: outputRoot,
    ownership: candidateOwnership,
    assertSafePath: assertSafeOutputPath,
    syncDirectory,
    conflict: formalOutputConflict,
    missingAllowed: true,
    maybeFault,
  });
  return installed;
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
    await retireOwnedPublicationCandidate({
      root: prepared.outputRoot,
      ownership: prepared.candidateOwnership,
      assertSafePath: assertSafeOutputPath,
      syncDirectory,
      conflict: formalOutputConflict,
      missingAllowed: true,
      maybeFault,
    });
  }
};
