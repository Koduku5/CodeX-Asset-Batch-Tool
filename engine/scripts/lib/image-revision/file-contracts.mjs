import fs from "node:fs/promises";
import path from "node:path";
import { revisionOutputRootFor } from "./paths.mjs";

import {
  assertSafeOutputPath,
  readStableProjectRootIdentity,
  readValidatedPngInfo,
  readValidatedReferenceImageInfo,
} from "../pipeline_runtime.mjs";

const readPngDimensions = async (filePath) => {
  const handle = await fs.open(filePath, "r");
  try {
    const header = Buffer.alloc(24);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead !== header.length) throw new Error(`PNG 文件头不完整：${filePath}`);
    return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
  } finally {
    await handle.close();
  }
};

export const readRevisionSourceSnapshot = async (paths, source) => {
  await assertSafeOutputPath(source.allowedRoot, source.absolute, {
    targetMayBeMissing: false,
  });
  const info = await readValidatedReferenceImageInfo(source.absolute);
  if (!info) {
    throw new Error(`返修源图不是安全、完整且受支持的 PNG：${source.relative}`);
  }
  return { ...info, ...await readPngDimensions(source.absolute) };
};

export const readProjectRootIdentity = async (paths) => (
  readStableProjectRootIdentity(paths.skillRoot)
);

export const assertRevisionSourceUnchanged = async (paths, item, source) => {
  if (item.projectRootIdentity) {
    const currentIdentity = await readProjectRootIdentity(paths);
    if (currentIdentity !== item.projectRootIdentity) {
      throw new Error("返修项目根身份已变化，禁止继续");
    }
  }
  const current = await readRevisionSourceSnapshot(paths, source);
  if (current.sha256 !== item.sourceSha256 || current.size !== item.sourceSize) {
    throw new Error(`返修源图已变化，禁止继续：${source.relative}`);
  }
  return current;
};

const sourceFileIdentity = (info) => Object.freeze({
  dev: info.dev,
  ino: info.ino,
  size: info.size,
  birthtimeMs: info.birthtimeMs,
  ctimeMs: info.ctimeMs,
  mtimeMs: info.mtimeMs,
});

const sameSourceFileIdentity = (left, right) => (
  left?.dev === right?.dev
  && left?.ino === right?.ino
  && left?.size === right?.size
  && left?.birthtimeMs === right?.birthtimeMs
  && left?.ctimeMs === right?.ctimeMs
  && left?.mtimeMs === right?.mtimeMs
);

export const prepareRevisionSourcePublication = async (paths, item, source) => {
  const before = await fs.lstat(source.absolute);
  if (!before.isFile() || before.isSymbolicLink()) {
    throw new Error(`返修源图不是安全普通文件：${source.relative}`);
  }
  const snapshot = await assertRevisionSourceUnchanged(paths, item, source);
  const after = await fs.lstat(source.absolute);
  const beforeIdentity = sourceFileIdentity(before);
  const identity = sourceFileIdentity(after);
  if (!sameSourceFileIdentity(beforeIdentity, identity)) {
    throw new Error(`返修源图在锁外准备期间发生变化：${source.relative}`);
  }
  return Object.freeze({ source, snapshot: Object.freeze(snapshot), identity });
};

export const assertPreparedRevisionSourceUnchanged = async (paths, item, prepared) => {
  if (item.projectRootIdentity) {
    const currentIdentity = await readProjectRootIdentity(paths);
    if (currentIdentity !== item.projectRootIdentity) {
      throw new Error("返修项目根身份已变化，禁止继续");
    }
  }
  const current = await fs.lstat(prepared.source.absolute);
  if (!current.isFile() || current.isSymbolicLink()
    || !sameSourceFileIdentity(sourceFileIdentity(current), prepared.identity)) {
    throw new Error(`返修源图在正式提交前发生变化：${prepared.source.relative}`);
  }
  return prepared.snapshot;
};

export const ensureRevisionOutputParent = async (paths, output) => {
  const outputRoot = revisionOutputRootFor(paths, output);
  await assertSafeOutputPath(paths.skillRoot, outputRoot);
  await fs.mkdir(outputRoot, { recursive: true });
  await assertSafeOutputPath(paths.skillRoot, outputRoot);
  await assertSafeOutputPath(outputRoot, output.absolute);
  await fs.mkdir(path.dirname(output.absolute), { recursive: true });
  await assertSafeOutputPath(outputRoot, output.absolute);
  const parentStat = await fs.lstat(path.dirname(output.absolute));
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) {
    throw new Error(`返修输出父级不是安全文件夹：${path.dirname(output.absolute)}`);
  }
};

export const assertRevisionOutputAbsent = async (paths, output) => {
  await assertSafeOutputPath(revisionOutputRootFor(paths, output), output.absolute);
  try {
    const stat = await fs.lstat(output.absolute);
    if (stat.isSymbolicLink()) throw new Error(`返修输出不能是符号链接：${output.relative}`);
    throw new Error(`返修输出已存在，禁止覆盖：${output.relative}`);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
};

export const readRevisionOutputSnapshot = async (paths, output) => {
  await assertSafeOutputPath(revisionOutputRootFor(paths, output), output.absolute, {
    targetMayBeMissing: false,
  });
  const info = await readValidatedPngInfo(output.absolute);
  if (!info) throw new Error(`返修输出不是完整有效的 PNG：${output.relative}`);
  return { ...info, ...await readPngDimensions(output.absolute) };
};

export const removeInvalidRevisionOutput = async (paths, output) => {
  await assertSafeOutputPath(revisionOutputRootFor(paths, output), output.absolute);
  let before;
  try {
    before = await fs.lstat(output.absolute);
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
  if (!before.isFile() || before.isSymbolicLink()) {
    throw new Error(`无效返修输出不是可安全清理的普通文件：${output.relative}`);
  }
  const valid = await readValidatedPngInfo(output.absolute);
  if (valid) throw new Error(`返修输出已是有效 PNG，不能按失败回写：${output.relative}`);
  const current = await fs.lstat(output.absolute);
  if (
    !current.isFile() ||
    current.isSymbolicLink() ||
    current.dev !== before.dev ||
    current.ino !== before.ino ||
    current.size !== before.size ||
    current.mtimeMs !== before.mtimeMs
  ) {
    throw new Error(`无效返修输出在校验期间发生变化，禁止自动清理：${output.relative}`);
  }
  await fs.unlink(output.absolute);
  return true;
};
