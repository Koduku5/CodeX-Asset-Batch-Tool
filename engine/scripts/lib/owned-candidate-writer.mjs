import fs from "node:fs/promises";
import path from "node:path";

import {
  capturedIdentitySurvivesHardLink,
  capturedIdentitySurvivesPublicationRename,
  sameCapturedFileIdentity,
} from "./exact-namespace.mjs";
import { reserveOwnedPrivateEntry } from "./owned-candidate-namespace.mjs";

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

const openReservedCreatorHandle = async ({
  targetPath,
  reservedIdentity,
  fileIdentity,
  conflict,
}) => {
  let handle;
  try {
    handle = await fs.open(targetPath, "r+");
  } catch (error) {
    if (["EACCES", "ENOENT", "EPERM"].includes(error?.code)) {
      throw conflict("exclusive publication private entry changed before creator handle bind");
    }
    throw error;
  }
  try {
    const [handleInfo, pathInfo] = await Promise.all([
      handle.stat({ bigint: true }),
      fs.lstat(targetPath, { bigint: true }),
    ]);
    const handleIdentity = fileIdentity(handleInfo);
    if (!handleInfo.isFile() || !pathInfo.isFile() || pathInfo.isSymbolicLink()
      || Number(handleInfo.size) !== 0 || Number(pathInfo.size) !== 0
      || !sameCapturedFileIdentity(reservedIdentity, handleIdentity)
      || !sameCapturedFileIdentity(reservedIdentity, fileIdentity(pathInfo))) {
      throw conflict("exclusive publication private entry changed before creator handle bind");
    }
    return Object.freeze({ handle, creatorIdentity: handleIdentity });
  } catch (error) {
    await handle.close().catch(() => {});
    if (["EACCES", "ENOENT", "EPERM"].includes(error?.code)) {
      throw conflict("exclusive publication private entry changed before creator handle bind");
    }
    throw error;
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
  reservedIdentity,
  conflict,
} = {}) => {
  if (typeof fileIdentity !== "function" || typeof conflict !== "function"
    || !reservedIdentity) {
    throw new TypeError("creator-bound candidate dependencies are invalid");
  }
  const reserved = await openReservedCreatorHandle({
    targetPath: temporaryPath,
    reservedIdentity,
    fileIdentity,
    conflict,
  });
  const candidateHandle = reserved.handle;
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
  reservePrivateFile,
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
  const anchorName = `${anchorPrefix}${randomId()}`;
  const anchorPath = path.join(containerPath, anchorName);
  await assertSafePath(root, anchorPath, { targetMayBeMissing: true });
  const reservedAnchorIdentity = await reserveOwnedPrivateEntry({
    root,
    parentPath: containerPath,
    entryName: anchorName,
    platform,
    expectedParentIdentity: createdContainerIdentity,
    reserveEntry: reservePrivateFile,
    conflict,
    description: "marker",
  });
  await maybeFault("after_owned_candidate_marker_anchor_reserve_before_handle_bind", Object.freeze({
    anchorPath,
    anchorIdentity: reservedAnchorIdentity,
  }));
  const anchorWriter = await openReservedCreatorHandle({
    targetPath: anchorPath,
    reservedIdentity: reservedAnchorIdentity,
    fileIdentity,
    conflict,
  });
  await anchorWriter.handle.sync();
  const anchorBeforeBind = anchorWriter.creatorIdentity;
  await anchorWriter.handle.close();
  await maybeFault("after_owned_candidate_marker_anchor_create", Object.freeze({
    anchorPath,
    anchorIdentity: anchorBeforeBind,
  }));
  const markerPath = path.join(containerPath, markerNameForAnchor(anchorBeforeBind));
  await assertSafePath(root, markerPath, { targetMayBeMissing: true });
  let retainedAnchorPath = anchorPath;
  let retainedAnchorIdentity = null;
  if (platform === "win32") {
    try {
      await moveExactFile(anchorPath, markerPath, {
        platform,
        expectedIdentity: anchorBeforeBind,
        expectedTargetParentIdentity: createdContainerIdentity,
        root,
      });
    } catch (error) {
      if (["EEXIST", "ENOENT", "ESAFEPATH", "ESOURCECHANGED", "ETARGETCHANGED"]
        .includes(error?.code)) {
        throw conflict("exclusive publication marker namespace changed during exact install");
      }
      throw error;
    }
    retainedAnchorPath = null;
  } else {
    await linkFile(anchorPath, markerPath);
    retainedAnchorIdentity = fileIdentity(await fs.lstat(anchorPath, { bigint: true }));
  }
  await maybeFault("after_owned_candidate_marker_install_before_path_identity", Object.freeze({
    markerPath,
    anchorIdentity: anchorBeforeBind,
  }));
  await syncDirectory(containerPath);
  await syncDirectory(parentPath);
  const markerInfo = await fs.lstat(markerPath, { bigint: true });
  const markerIdentity = fileIdentity(markerInfo);
  const markerSurvivedInstall = platform === "win32"
    ? capturedIdentitySurvivesPublicationRename(anchorBeforeBind, markerIdentity, platform)
    : capturedIdentitySurvivesHardLink(anchorBeforeBind, markerIdentity);
  if (!markerInfo.isFile() || markerInfo.isSymbolicLink() || Number(markerInfo.size) !== 0
    || !markerSurvivedInstall
    || path.basename(markerPath) !== markerNameForAnchor(anchorBeforeBind)) {
    throw conflict("exclusive publication owner marker changed before identity was durable");
  }
  const containerIdentity = await assertContainer(
    "exclusive publication candidate container changed while ownership became durable",
  );
  return Object.freeze({
    containerIdentity,
    markerPath,
    markerIdentity,
    anchorPath: retainedAnchorPath,
    anchorIdentity: retainedAnchorIdentity,
  });
};
