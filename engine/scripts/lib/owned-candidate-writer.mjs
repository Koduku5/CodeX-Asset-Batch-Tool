import fs from "node:fs/promises";
import path from "node:path";

import { sameCapturedFileIdentity } from "./exact-namespace.mjs";

const COPY_BUFFER_BYTES = 1024 * 1024;

const writeAll = async (handle, buffer, length) => {
  let offset = 0;
  while (offset < length) {
    const { bytesWritten } = await handle.write(buffer, offset, length - offset);
    if (bytesWritten === 0) {
      const error = new Error("exclusive candidate write made no progress");
      error.code = "EIO";
      throw error;
    }
    offset += bytesWritten;
  }
};

/**
 * Copy one source into a namespace entry created by this exact open handle.
 * The returned handle remains open so its caller can bind all subsequent path
 * observations and owner-marker persistence to the creator's file object.
 */
export const openCreatorBoundCandidate = async ({
  sourcePath,
  temporaryPath,
  fileIdentity,
} = {}) => {
  if (typeof fileIdentity !== "function") {
    throw new TypeError("creator-bound candidate fileIdentity must be a function");
  }
  const candidateHandle = await fs.open(temporaryPath, "wx");
  try {
    const sourceHandle = await fs.open(sourcePath, "r");
    try {
      const buffer = Buffer.allocUnsafe(COPY_BUFFER_BYTES);
      while (true) {
        const { bytesRead } = await sourceHandle.read(buffer, 0, buffer.length);
        if (bytesRead === 0) break;
        await writeAll(candidateHandle, buffer, bytesRead);
      }
    } finally {
      await sourceHandle.close();
    }
    await candidateHandle.sync();
    const creatorInfo = await candidateHandle.stat({ bigint: true });
    if (!creatorInfo.isFile()) {
      throw new Error("exclusive candidate creator handle is not a regular file");
    }
    return Object.freeze({
      handle: candidateHandle,
      creatorIdentity: fileIdentity(creatorInfo),
    });
  } catch (error) {
    await candidateHandle.close().catch(() => {});
    throw error;
  }
};

/** Verify that the public candidate path still names the creator's open file. */
export const assertCreatorBoundCandidatePath = async ({
  writer,
  temporaryPath,
  fileIdentity,
  conflict,
} = {}) => {
  if (!writer?.handle || typeof fileIdentity !== "function" || typeof conflict !== "function") {
    throw new TypeError("creator-bound candidate verification dependencies are invalid");
  }
  let pathInfo;
  try {
    pathInfo = await fs.lstat(temporaryPath, { bigint: true });
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    throw conflict("exclusive publication candidate disappeared before ownership was durable");
  }
  const handleInfo = await writer.handle.stat({ bigint: true });
  const pathIdentity = fileIdentity(pathInfo);
  const handleIdentity = fileIdentity(handleInfo);
  if (!pathInfo.isFile() || pathInfo.isSymbolicLink()
    || !sameCapturedFileIdentity(writer.creatorIdentity, handleIdentity)
    || !sameCapturedFileIdentity(writer.creatorIdentity, pathIdentity)) {
    throw conflict("exclusive publication candidate changed before ownership was durable");
  }
  return pathIdentity;
};

/** Persist the owner marker only inside the exact container this call made. */
export const persistCreatorBoundMarker = async ({
  root,
  parentPath,
  containerPath,
  createdContainerIdentity,
  anchorPrefix,
  assertSafePath,
  fileIdentity,
  sameObject,
  conflict,
  maybeFault,
  randomId,
  markerNameForAnchor,
  moveExactFile,
  linkFile,
  syncDirectory,
  platform,
} = {}) => {
  const assertContainer = async (message) => {
    const info = await fs.lstat(containerPath, { bigint: true });
    const identity = fileIdentity(info);
    if (!info.isDirectory() || info.isSymbolicLink()
      || !sameObject(createdContainerIdentity, identity)) {
      throw conflict(message);
    }
    return identity;
  };
  await assertContainer("exclusive publication candidate container changed before ownership was durable");
  const anchorPath = path.join(containerPath, `${anchorPrefix}${randomId()}`);
  await assertSafePath(root, anchorPath, { targetMayBeMissing: true });
  const anchorHandle = await fs.open(anchorPath, "wx");
  try {
    await anchorHandle.sync();
  } finally {
    await anchorHandle.close();
  }
  const anchorBeforeBind = fileIdentity(await fs.lstat(anchorPath, { bigint: true }));
  await maybeFault("after_owned_candidate_marker_anchor_create", Object.freeze({
    anchorPath,
    anchorIdentity: anchorBeforeBind,
  }));
  const markerPath = path.join(containerPath, markerNameForAnchor(anchorBeforeBind));
  await assertSafePath(root, markerPath, { targetMayBeMissing: true });
  let retainedAnchorPath = anchorPath;
  let retainedAnchorIdentity = null;
  if (platform === "win32") {
    await moveExactFile(anchorPath, markerPath, {
      platform,
      expectedIdentity: anchorBeforeBind,
      root,
    });
    retainedAnchorPath = null;
  } else {
    await linkFile(anchorPath, markerPath);
    retainedAnchorIdentity = fileIdentity(await fs.lstat(anchorPath, { bigint: true }));
  }
  await syncDirectory(containerPath);
  await syncDirectory(parentPath);
  const markerInfo = await fs.lstat(markerPath, { bigint: true });
  const containerIdentity = await assertContainer(
    "exclusive publication candidate container changed while ownership became durable",
  );
  return Object.freeze({
    containerIdentity,
    markerPath,
    markerIdentity: fileIdentity(markerInfo),
    anchorPath: retainedAnchorPath,
    anchorIdentity: retainedAnchorIdentity,
  });
};
