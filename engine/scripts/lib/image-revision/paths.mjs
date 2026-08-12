import fs from "node:fs/promises";
import path from "node:path";

import { assertSafeOutputPath, cleanText, isPathWithinOrSame } from "../pipeline_runtime.mjs";
import { IMAGE_REVISION_ASSET_FOLDERS, SHA256_PATTERN } from "./constants.mjs";

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;

export const toPosixRelativePath = (value, label = "项目相对路径") => {
  const text = cleanText(value);
  if (
    !text ||
    text.length > 2_000 ||
    text.includes("\\") ||
    CONTROL_CHARACTERS.test(text) ||
    path.posix.isAbsolute(text) ||
    /^[a-zA-Z]:/u.test(text)
  ) {
    throw new Error(`${label}必须是安全的 POSIX 项目相对路径`);
  }
  const normalized = path.posix.normalize(text);
  if (
    normalized !== text ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../")
  ) {
    throw new Error(`${label}包含不安全的路径片段：${text}`);
  }
  return normalized;
};

export const getImageRevisionPaths = (skillRootArg) => {
  const skillRoot = path.resolve(skillRootArg);
  const cacheDir = path.join(skillRoot, "cache");
  const revisionCacheDir = path.join(cacheDir, "图片返修");
  const galleryRoot = path.join(cacheDir, "图库");
  const imageOutputRoot = path.join(skillRoot, "输出", "资产图");
  return Object.freeze({
    skillRoot,
    cacheDir,
    revisionCacheDir,
    queuePath: path.join(revisionCacheDir, "队列.json"),
    progressPath: path.join(revisionCacheDir, "进度.json"),
    workerReceiptPath: path.join(revisionCacheDir, "worker-receipt.json"),
    promptEvidencePath: path.join(revisionCacheDir, "prompt-evidence.json"),
    queueMutationLockPath: path.join(revisionCacheDir, ".queue.lock"),
    pipelineLockPath: path.join(cacheDir, ".pipeline.lock"),
    imageOutputRoot,
    revisionOutputRoot: path.join(imageOutputRoot, "返修"),
    galleryRoot,
    galleryBlobRoot: path.join(galleryRoot, "blobs"),
    galleryReceiptRoot: path.join(galleryRoot, "receipts"),
  });
};

export const ensureImageRevisionCache = async (paths) => {
  await assertSafeOutputPath(paths.skillRoot, paths.cacheDir);
  await fs.mkdir(paths.cacheDir, { recursive: true });
  await assertSafeOutputPath(paths.skillRoot, paths.cacheDir);
  await assertSafeOutputPath(paths.cacheDir, paths.revisionCacheDir);
  await fs.mkdir(paths.revisionCacheDir, { recursive: true });
  await assertSafeOutputPath(paths.cacheDir, paths.revisionCacheDir);
  for (const target of [
    paths.queuePath,
    paths.progressPath,
    paths.workerReceiptPath,
    paths.promptEvidencePath,
    paths.queueMutationLockPath,
    paths.pipelineLockPath,
  ]) {
    const root = target === paths.pipelineLockPath ? paths.cacheDir : paths.revisionCacheDir;
    await assertSafeOutputPath(root, target);
  }
  return paths;
};

export const resolveProjectRelativePath = (paths, relativePath, label) => {
  const relative = toPosixRelativePath(relativePath, label);
  const absolute = path.resolve(paths.skillRoot, ...relative.split("/"));
  if (!isPathWithinOrSame(absolute, paths.skillRoot) || absolute === paths.skillRoot) {
    throw new Error(`${label}越出项目根：${relative}`);
  }
  return { relative, absolute };
};

export const resolveRevisionSourcePath = (paths, relativePath) => {
  const resolved = resolveProjectRelativePath(paths, relativePath, "返修源图路径");
  const allowedRoot = [paths.imageOutputRoot, paths.galleryBlobRoot].find((root) => (
    isPathWithinOrSame(resolved.absolute, root) && resolved.absolute !== root
  ));
  if (!allowedRoot) {
    throw new Error(`返修源图必须位于 输出/资产图 或 cache/图库/blobs：${resolved.relative}`);
  }
  if (allowedRoot === paths.galleryBlobRoot
    && !/^cache\/图库\/blobs\/[a-f0-9]{2}\/[a-f0-9]{64}\.png$/u.test(resolved.relative)) {
    throw new Error(`返修图库 blob 路径格式无效：${resolved.relative}`);
  }
  return { ...resolved, allowedRoot };
};

export const galleryBlobRelativePath = (sha256) => {
  if (!SHA256_PATTERN.test(sha256)) throw new Error("图库 blob sha256 无效");
  return path.posix.join("cache", "图库", "blobs", sha256.slice(0, 2), `${sha256}.png`);
};

export const resolveGalleryBlobPath = (paths, sha256) => {
  const relative = galleryBlobRelativePath(sha256);
  const resolved = resolveProjectRelativePath(paths, relative, "图库 blob 路径");
  if (!isPathWithinOrSame(resolved.absolute, paths.galleryBlobRoot)) {
    throw new Error(`图库 blob 路径越出图库存储：${relative}`);
  }
  return resolved;
};

export const makeRevisionOutputRelativePath = ({ assetId, assetType, imageId }) =>
  path.posix.join(
    "输出",
    "资产图",
    "返修",
    IMAGE_REVISION_ASSET_FOLDERS[assetType],
    assetId,
    `${imageId}.png`,
  );

export const resolveRevisionOutputPath = (paths, relativePath) => {
  const resolved = resolveProjectRelativePath(paths, relativePath, "返修输出路径");
  if (
    !isPathWithinOrSame(resolved.absolute, paths.revisionOutputRoot) ||
    resolved.absolute === paths.revisionOutputRoot
  ) {
    throw new Error(`返修输出必须位于 输出/资产图/返修：${resolved.relative}`);
  }
  return resolved;
};

export const workerReceiptRelativePath = (paths) =>
  path.relative(paths.skillRoot, paths.workerReceiptPath).split(path.sep).join("/");

export const promptEvidenceRelativePath = (paths) =>
  path.relative(paths.skillRoot, paths.promptEvidencePath).split(path.sep).join("/");

export const galleryReceiptRelativePath = (paths, imageId) =>
  path.relative(paths.skillRoot, path.join(paths.galleryReceiptRoot, `${imageId}.json`))
    .split(path.sep)
    .join("/");
