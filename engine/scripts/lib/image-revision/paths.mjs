import fs from "node:fs/promises";
import path from "node:path";

import { assertSafeOutputPath, cleanText, isPathWithinOrSame } from "../pipeline_runtime.mjs";
import {
  PROJECT_STORAGE_LAYOUT_VERSION,
  projectOwnerPath,
  projectStorageLayoutVersionForScreenplayRoot,
  screenplayStoragePaths,
} from "../project-storage-layout.mjs";
import { IMAGE_REVISION_ASSET_FOLDERS, SHA256_PATTERN } from "./constants.mjs";
import { isGalleryIdentityFolder } from "../gallery-output-layout.mjs";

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
  const projectCacheRoot = path.join(skillRoot, "cache");
  const screenplayRoot = projectOwnerPath(skillRoot, "screenplay");
  const groupedLayout = projectStorageLayoutVersionForScreenplayRoot(screenplayRoot)
    === PROJECT_STORAGE_LAYOUT_VERSION;
  const cacheDir = groupedLayout ? screenplayRoot : projectCacheRoot;
  const revisionCacheDir = groupedLayout
    ? projectOwnerPath(skillRoot, "imageRevisions")
    : path.join(projectCacheRoot, "图片返修");
  const galleryRoot = groupedLayout
    ? projectOwnerPath(skillRoot, "gallery")
    : path.join(projectCacheRoot, "图库");
  const imageOutputRoot = path.join(skillRoot, "输出", "资产图");
  const revisionReferenceRoot = path.join(revisionCacheDir, "references", "blobs");
  return Object.freeze({
    skillRoot,
    groupedLayout,
    projectCacheRoot,
    screenplayRoot,
    cacheDir,
    revisionCacheDir,
    queuePath: path.join(revisionCacheDir, "队列.json"),
    progressPath: path.join(revisionCacheDir, "进度.json"),
    workerReceiptPath: path.join(revisionCacheDir, "worker-receipt.json"),
    promptEvidencePath: path.join(revisionCacheDir, "prompt-evidence.json"),
    poolConfigPath: path.join(revisionCacheDir, "pool-config.v1.json"),
    poolStatePath: path.join(revisionCacheDir, "pool-state.v1.json"),
    derivationPoolStatePath: path.join(revisionCacheDir, "pool-state.derivation.v1.json"),
    queueMutationLockPath: path.join(revisionCacheDir, ".queue.lock"),
    pipelineLockPath: groupedLayout
      ? screenplayStoragePaths(screenplayRoot).pipelineLock
      : path.join(cacheDir, ".pipeline.lock"),
    imageOutputRoot,
    revisionOutputRoot: path.join(imageOutputRoot, "返修"),
    revisionReferenceRoot,
    galleryRoot,
    galleryBlobRoot: path.join(galleryRoot, "blobs"),
    galleryReceiptRoot: path.join(galleryRoot, "receipts"),
  });
};

export const ensureImageRevisionCache = async (paths) => {
  await assertSafeOutputPath(paths.skillRoot, paths.cacheDir);
  await fs.mkdir(paths.cacheDir, { recursive: true });
  await assertSafeOutputPath(paths.skillRoot, paths.cacheDir);
  await assertSafeOutputPath(paths.skillRoot, paths.revisionCacheDir);
  await fs.mkdir(paths.revisionCacheDir, { recursive: true });
  await assertSafeOutputPath(paths.skillRoot, paths.revisionCacheDir);
  for (const target of [
    paths.queuePath,
    paths.progressPath,
    paths.workerReceiptPath,
    paths.promptEvidencePath,
    paths.poolConfigPath,
    paths.poolStatePath,
    paths.derivationPoolStatePath,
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

const normalizeGroupedGalleryBlobPath = (paths, value) => {
  const relative = toPosixRelativePath(value, "返修源图路径");
  if (!paths.groupedLayout) return relative;
  for (const prefix of ["cache/图库/blobs/", "state/gallery/blobs/"]) {
    if (!relative.startsWith(prefix)) continue;
    const parts = relative.slice(prefix.length).split("/");
    const filename = parts.length === 2 ? parts[1] : "";
    const digest = filename.endsWith(".png") ? filename.slice(0, -4) : "";
    if (SHA256_PATTERN.test(digest) && parts[0] === digest.slice(0, 2)) {
      return galleryBlobRelativePath(digest, paths);
    }
  }
  return relative;
};

export const resolveRevisionSourcePath = (paths, relativePath) => {
  const compatibleRelative = normalizeGroupedGalleryBlobPath(paths, relativePath);
  const resolved = resolveProjectRelativePath(paths, compatibleRelative, "返修源图路径");
  const allowedRoot = [paths.imageOutputRoot, paths.galleryBlobRoot, paths.revisionReferenceRoot].find((root) => (
    isPathWithinOrSame(resolved.absolute, root) && resolved.absolute !== root
  ));
  if (!allowedRoot) {
    const galleryLabel = path.relative(paths.skillRoot, paths.galleryBlobRoot)
      .split(path.sep)
      .join("/");
    throw new Error(`返修源图必须位于 输出/资产图、${galleryLabel} 或图库返修参考存储：${resolved.relative}`);
  }
  if (allowedRoot === paths.galleryBlobRoot) {
    const filename = path.posix.basename(resolved.relative);
    const digest = filename.endsWith(".png") ? filename.slice(0, -4) : "";
    if (!SHA256_PATTERN.test(digest)
      || resolved.relative !== galleryBlobRelativePath(digest, paths)) {
      throw new Error(`返修图库 blob 路径格式无效：${resolved.relative}`);
    }
  }
  if (allowedRoot === paths.revisionReferenceRoot) {
    const filename = path.posix.basename(resolved.relative);
    const digest = filename.endsWith(".png") ? filename.slice(0, -4) : "";
    const parent = path.posix.basename(path.posix.dirname(resolved.relative));
    if (!SHA256_PATTERN.test(digest) || parent !== digest.slice(0, 2)) {
      throw new Error(`图库返修参考图路径格式无效：${resolved.relative}`);
    }
  }
  return { ...resolved, allowedRoot };
};

export const galleryBlobRelativePath = (sha256, paths = null) => {
  if (!SHA256_PATTERN.test(sha256)) throw new Error("图库 blob sha256 无效");
  const blobRoot = paths
    ? path.relative(paths.skillRoot, paths.galleryBlobRoot).split(path.sep).join("/")
    : path.posix.join("cache", "图库", "blobs");
  return path.posix.join(blobRoot, sha256.slice(0, 2), `${sha256}.png`);
};

export const resolveGalleryBlobPath = (paths, sha256) => {
  const relative = galleryBlobRelativePath(sha256, paths);
  const resolved = resolveProjectRelativePath(paths, relative, "图库 blob 路径");
  if (!isPathWithinOrSame(resolved.absolute, paths.galleryBlobRoot)) {
    throw new Error(`图库 blob 路径越出图库存储：${relative}`);
  }
  return resolved;
};

export const makeRevisionOutputRelativePath = ({ assetId, assetType, imageId, deliveryFolder }) => {
  if (deliveryFolder !== undefined) {
    if (!isGalleryIdentityFolder(deliveryFolder)) throw new Error("图库交付目录身份无效");
    return path.posix.join("输出", "资产图", IMAGE_REVISION_ASSET_FOLDERS[assetType], deliveryFolder, `${assetId}_${imageId}.png`);
  }
  return path.posix.join(
    "输出",
    "资产图",
    "返修",
    IMAGE_REVISION_ASSET_FOLDERS[assetType],
    assetId,
    `${imageId}.png`,
  );
};

export const resolveRevisionOutputPath = (paths, relativePath) => {
  const resolved = resolveProjectRelativePath(paths, relativePath, "返修输出路径");
  const parts = resolved.relative.split('/');
  const groupedDelivery = parts.length === 6 && parts[0] === '输出' && parts[1] === '资产图'
    && Object.values(IMAGE_REVISION_ASSET_FOLDERS).includes(parts[2])
    && isGalleryIdentityFolder(`${parts[3]}/${parts[4]}`)
    && /^[^/]+_img-[a-f0-9]{64}\.png$/u.test(parts[5]);
  if (
    !groupedDelivery && (!isPathWithinOrSame(resolved.absolute, paths.revisionOutputRoot) ||
    resolved.absolute === paths.revisionOutputRoot)
  ) {
    throw new Error(`返修输出必须位于受控图库交付目录或 输出/资产图/返修：${resolved.relative}`);
  }
  return resolved;
};

export const revisionOutputRootFor = (paths, output) => {
  const resolved = resolveRevisionOutputPath(paths, output.relative);
  if (resolved.absolute !== output.absolute) throw new Error('返修输出路径与项目相对路径不一致');
  return isPathWithinOrSame(resolved.absolute, paths.revisionOutputRoot)
    ? paths.revisionOutputRoot : paths.imageOutputRoot;
};

export const workerReceiptRelativePath = (paths) =>
  path.relative(paths.skillRoot, paths.workerReceiptPath).split(path.sep).join("/");

export const promptEvidenceRelativePath = (paths) =>
  path.relative(paths.skillRoot, paths.promptEvidencePath).split(path.sep).join("/");

export const galleryReceiptRelativePath = (paths, imageId) =>
  path.relative(paths.skillRoot, path.join(paths.galleryReceiptRoot, `${imageId}.json`))
    .split(path.sep)
    .join("/");
