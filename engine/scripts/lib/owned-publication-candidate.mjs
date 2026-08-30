import crypto from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import {
  captureFileIdentity,
  moveFileNoReplace,
  moveDirectoryNoReplace,
  removeDirectoryExact,
  sameCapturedFileIdentity,
  unlinkFileExact,
} from "./exact-namespace.mjs";

const OWNER_FILE_PATTERN = /^owner-([a-f0-9]{64})-([a-f0-9]{32})$/u;
const OWNER_ANCHOR_PREFIX = ".owner-anchor-";
const RETIRED_SUFFIX_PATTERN = /^(.+)-([a-f0-9]{32})-([a-f0-9]{32})$/u;
const stableIdentity = (identity) => ({
  dev: identity.devExact ?? String(identity.dev),
  ino: identity.inoExact ?? String(identity.ino),
  size: identity.sizeExact ?? String(identity.size),
  birthtimeMs: String(identity.birthtimeMs),
  ctimeMs: String(identity.ctimeMs),
  mtimeMs: String(identity.mtimeMs),
});

const ownedCandidateDigest = (identity) => crypto.createHash("sha256")
  .update(JSON.stringify(stableIdentity(identity)), "utf8")
  .digest("hex");

const objectToken = (identity) => crypto.createHash("sha256").update(JSON.stringify({
  dev: identity.devExact ?? String(identity.dev),
  ino: identity.inoExact ?? String(identity.ino),
}), "utf8").digest("hex").slice(0, 32);

const sameCandidateObject = (left, right) => objectToken(left) === objectToken(right);
const retirementPrefixFor = (containerPrefix) => `.publication-retired-${crypto
  .createHash("sha256").update(containerPrefix, "utf8").digest("hex").slice(0, 32)}-`;

const assertCandidateParent = async (root, parentPath, assertSafePath) => {
  if (path.relative(root, parentPath) !== "") {
    await assertSafePath(root, parentPath, { targetMayBeMissing: false });
  }
  const parent = await fs.lstat(parentPath);
  if (!parent.isDirectory() || parent.isSymbolicLink()) {
    throw new Error(`publication candidate parent is not a safe directory: ${parentPath}`);
  }
};

const readRetiredOwnership = async ({
  root,
  parentPath,
  containerPrefix,
  retirementPrefix,
  entry,
  assertSafePath,
  fileIdentity,
}) => {
  const suffix = entry.name.slice(retirementPrefix.length).match(RETIRED_SUFFIX_PATTERN);
  if (!suffix) return null;
  const [, activeSuffix, containerToken, markerToken] = suffix;
  const retirementPath = path.join(parentPath, entry.name);
  await assertSafePath(root, retirementPath, { targetMayBeMissing: false });
  const info = await fs.lstat(retirementPath, { bigint: true });
  const retirementIdentity = fileIdentity(info);
  if ((!info.isFile() && !info.isDirectory()) || info.isSymbolicLink()
    || (info.isFile() && Number(info.size) !== 0)
    || objectToken(retirementIdentity) !== markerToken
    || (info.isDirectory() && (await fs.readdir(retirementPath)).length !== 0)) return null;
  return Object.freeze({
    retirementPath,
    retirementIdentity,
    containerPath: path.join(parentPath, `${containerPrefix}${activeSuffix}`),
    containerToken,
    parentPath,
  });
};

/**
 * Discover only candidates whose exact identity is durably named by their
 * private owner marker. Unknown or replaced files are never opened for
 * writing merely because their bytes or public operation token happen to
 * match.
 */
export const discoverOwnedPublicationCandidates = async ({
  root,
  parentPath,
  containerPrefix,
  assertSafePath,
  fileIdentity,
  readCandidate,
  snapshotsMatch,
  expected,
} = {}) => {
  for (const dependency of [assertSafePath, fileIdentity, readCandidate, snapshotsMatch]) {
    if (typeof dependency !== "function") {
      throw new TypeError("owned publication candidate dependencies must be functions");
    }
  }
  await assertCandidateParent(root, parentPath, assertSafePath);
  const entries = await fs.readdir(parentPath, { withFileTypes: true });
  const retirementPrefix = retirementPrefixFor(containerPrefix);
  const candidates = [];
  const retired = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (entry.name.startsWith(retirementPrefix)) {
      const ownership = await readRetiredOwnership({
        root,
        parentPath,
        containerPrefix,
        retirementPrefix,
        entry,
        assertSafePath,
        fileIdentity,
      });
      if (ownership) retired.push(ownership);
      continue;
    }
    if (!entry.name.startsWith(containerPrefix)) continue;
    if (!entry.isDirectory()) continue;
    const containerPath = path.join(parentPath, entry.name);
    await assertSafePath(root, containerPath, { targetMayBeMissing: false });
    const containerInfo = await fs.lstat(containerPath, { bigint: true });
    if (!containerInfo.isDirectory() || containerInfo.isSymbolicLink()) continue;
    const containerIdentity = fileIdentity(containerInfo);
    const contents = await fs.readdir(containerPath, { withFileTypes: true });
    const ownerEntries = contents.filter((item) => (
      item.isFile() && !item.isSymbolicLink() && OWNER_FILE_PATTERN.test(item.name)
    ));
    const anchorEntries = contents.filter((item) => (
      item.isFile() && !item.isSymbolicLink() && item.name.startsWith(OWNER_ANCHOR_PREFIX)
    ));
    const candidateEntries = contents.filter((item) => (
      item.name === "candidate.png" && item.isFile() && !item.isSymbolicLink()
    ));
    if (ownerEntries.length !== 1) continue;
    const markerPath = path.join(containerPath, ownerEntries[0].name);
    await assertSafePath(root, markerPath, { targetMayBeMissing: false });
    const markerInfo = await fs.lstat(markerPath, { bigint: true });
    const ownerMatch = ownerEntries[0].name.match(OWNER_FILE_PATTERN);
    const markerIdentity = fileIdentity(markerInfo);
    if (!markerInfo.isFile() || markerInfo.isSymbolicLink() || Number(markerInfo.size) !== 0
      || objectToken(markerIdentity) !== ownerMatch?.[2]
      || anchorEntries.length > 1) continue;
    let anchorPath = null;
    let anchorIdentity = null;
    if (anchorEntries.length === 1) {
      anchorPath = path.join(containerPath, anchorEntries[0].name);
      await assertSafePath(root, anchorPath, { targetMayBeMissing: false });
      const anchorInfo = await fs.lstat(anchorPath, { bigint: true });
      anchorIdentity = fileIdentity(anchorInfo);
      if (!anchorInfo.isFile() || anchorInfo.isSymbolicLink() || Number(anchorInfo.size) !== 0
        || !sameCandidateObject(markerIdentity, anchorIdentity)) continue;
    }
    const ownership = Object.freeze({
      containerPath,
      containerIdentity,
      markerPath,
      markerIdentity,
      anchorPath,
      anchorIdentity,
      parentPath,
      containerPrefix,
    });
    const expectedScaffoldEntries = 1 + anchorEntries.length;
    if (candidateEntries.length === 0 && contents.length === expectedScaffoldEntries) {
      retired.push(ownership);
      continue;
    }
    if (candidateEntries.length !== 1 || contents.length !== expectedScaffoldEntries + 1) continue;
    const temporaryPath = path.join(containerPath, "candidate.png");
    await assertSafePath(root, temporaryPath, { targetMayBeMissing: false });
    const ownerDigest = ownerMatch?.[1];
    let anchoredInfo;
    try {
      anchoredInfo = await fs.lstat(temporaryPath, { bigint: true });
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    if (!anchoredInfo.isFile() || anchoredInfo.isSymbolicLink()
      || ownedCandidateDigest(fileIdentity(anchoredInfo)) !== ownerDigest) continue;
    let candidate;
    try {
      candidate = await readCandidate(temporaryPath);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    if (candidate.snapshot === null
      || !snapshotsMatch(candidate.snapshot, expected)
      || ownedCandidateDigest(candidate.identity) !== ownerDigest) continue;
    candidates.push(Object.freeze({
      temporaryPath,
      temporaryIdentity: candidate.identity,
      snapshot: candidate.snapshot,
      ownership,
    }));
  }
  return Object.freeze({
    candidates: Object.freeze(candidates),
    retired: Object.freeze(retired),
  });
};

/** Create and durably identify one fresh private candidate. */
export const createOwnedPublicationCandidate = async ({
  root,
  parentPath,
  containerPrefix,
  sourcePath,
  expected,
  assertSafePath,
  fileIdentity,
  readCandidate,
  snapshotsMatch,
  syncDirectory,
  conflict,
  maybeFault = () => {},
  copyFile = fs.copyFile,
  linkFile = fs.link,
  moveExactFile = moveFileNoReplace,
  platform = process.platform,
  randomId = crypto.randomUUID,
} = {}) => {
  for (const dependency of [
    assertSafePath,
    fileIdentity,
    readCandidate,
    snapshotsMatch,
    syncDirectory,
    conflict,
    maybeFault,
    copyFile,
    linkFile,
    moveExactFile,
    randomId,
  ]) {
    if (typeof dependency !== "function") {
      throw new TypeError("owned publication candidate dependencies must be functions");
    }
  }
  await assertCandidateParent(root, parentPath, assertSafePath);
  const containerPath = path.join(parentPath, `${containerPrefix}${randomId()}`);
  await assertSafePath(root, containerPath, { targetMayBeMissing: true });
  await fs.mkdir(containerPath);
  await assertSafePath(root, containerPath, { targetMayBeMissing: false });
  const createdContainer = await fs.lstat(containerPath, { bigint: true });
  await syncDirectory(parentPath);
  await maybeFault("after_owned_candidate_container_create", Object.freeze({
    containerPath,
    containerIdentity: fileIdentity(createdContainer),
  }));
  const temporaryPath = path.join(containerPath, "candidate.png");
  await assertSafePath(root, temporaryPath, { targetMayBeMissing: true });
  await copyFile(sourcePath, temporaryPath, fsConstants.COPYFILE_EXCL);
  const candidate = await readCandidate(temporaryPath);
  if (candidate.snapshot === null || !snapshotsMatch(candidate.snapshot, expected)) {
    throw conflict("fresh exclusive publication candidate does not match its source");
  }
  await maybeFault("after_owned_candidate_copy_before_identity_marker", Object.freeze({
    temporaryPath,
    temporaryIdentity: candidate.identity,
  }));
  const anchorPath = path.join(containerPath, `${OWNER_ANCHOR_PREFIX}${randomId()}`);
  await assertSafePath(root, anchorPath, { targetMayBeMissing: true });
  const markerHandle = await fs.open(anchorPath, "wx");
  try {
    await markerHandle.sync();
  } finally {
    await markerHandle.close();
  }
  const anchorBeforeBind = fileIdentity(await fs.lstat(anchorPath, { bigint: true }));
  await maybeFault("after_owned_candidate_marker_anchor_create", Object.freeze({
    anchorPath,
    anchorIdentity: anchorBeforeBind,
  }));
  const markerPath = path.join(
    containerPath,
    `owner-${ownedCandidateDigest(candidate.identity)}-${objectToken(anchorBeforeBind)}`,
  );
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
  const [containerInfo, markerInfo] = await Promise.all([
    fs.lstat(containerPath, { bigint: true }),
    fs.lstat(markerPath, { bigint: true }),
  ]);
  await maybeFault("after_owned_candidate_identity_marker", Object.freeze({
    temporaryPath,
    temporaryIdentity: candidate.identity,
    markerPath,
  }));
  return Object.freeze({
    temporaryPath,
    temporaryIdentity: candidate.identity,
    snapshot: candidate.snapshot,
    ownership: Object.freeze({
      containerPath,
      containerIdentity: fileIdentity(containerInfo),
      markerPath,
      markerIdentity: fileIdentity(markerInfo),
      anchorPath: retainedAnchorPath,
      anchorIdentity: retainedAnchorIdentity,
      parentPath,
      containerPrefix,
    }),
  });
};

const cleanupRetiredScaffold = async ({
  root,
  ownership,
  assertSafePath,
  syncDirectory,
  maybeFault,
  fileIdentity,
  removeExactFile,
  removeExactDirectory,
}) => {
  const {
    retirementPath,
    retirementIdentity,
    containerPath,
    containerToken,
    parentPath,
  } = ownership;
  await assertSafePath(root, retirementPath, { targetMayBeMissing: false });
  const retirementInfo = await fs.lstat(retirementPath, { bigint: true });
  const currentRetirementIdentity = fileIdentity(retirementInfo);
  if ((!retirementInfo.isFile() && !retirementInfo.isDirectory())
    || retirementInfo.isSymbolicLink()
    || (retirementInfo.isFile() && Number(retirementInfo.size) !== 0)
    || !sameCapturedFileIdentity(retirementIdentity, currentRetirementIdentity)
    || (retirementInfo.isDirectory()
      && (await fs.readdir(retirementPath)).length !== 0)) return false;
  let removeContainer = false;
  let currentContainerIdentity = null;
  try {
    await assertSafePath(root, containerPath, { targetMayBeMissing: false });
    const containerInfo = await fs.lstat(containerPath, { bigint: true });
    currentContainerIdentity = fileIdentity(containerInfo);
    if (!containerInfo.isDirectory() || containerInfo.isSymbolicLink()
      || objectToken(currentContainerIdentity) !== containerToken
      || (await fs.readdir(containerPath)).length !== 0) return false;
    removeContainer = true;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  if (removeContainer) {
    await maybeFault("before_owned_candidate_container_retire", Object.freeze({
      containerPath,
      containerIdentity: currentContainerIdentity,
    }));
    await removeExactDirectory(containerPath, {
      expectedIdentity: currentContainerIdentity,
      root,
    });
    await syncDirectory(parentPath);
    await maybeFault("after_owned_candidate_container_retire", Object.freeze({
      containerPath,
      containerIdentity: currentContainerIdentity,
    }));
  }
  await maybeFault("before_owned_candidate_retirement_marker_retire", Object.freeze({
    retirementPath,
    retirementIdentity: currentRetirementIdentity,
  }));
  const removeRetirement = retirementInfo.isDirectory() ? removeExactDirectory : removeExactFile;
  await removeRetirement(retirementPath, {
    expectedIdentity: currentRetirementIdentity,
    root,
  });
  await syncDirectory(parentPath);
  await maybeFault("after_owned_candidate_retirement_marker_retire", Object.freeze({
    retirementPath,
    retirementIdentity: currentRetirementIdentity,
  }));
  return true;
};

/**
 * Retire empty owner scaffolding through a sibling marker whose name retains
 * both scaffold object identities. A crash after either exact removal can be
 * replayed without treating a replacement at either public path as owned.
 */
export const retireOwnedPublicationCandidate = async ({
  root,
  ownership,
  assertSafePath,
  syncDirectory,
  conflict,
  missingAllowed = false,
  maybeFault = () => {},
  fileIdentity = captureFileIdentity,
  sameFileIdentity = sameCapturedFileIdentity,
  moveExactFile = moveFileNoReplace,
  moveExactDirectory = moveDirectoryNoReplace,
  removeExactFile = unlinkFileExact,
  removeExactDirectory = removeDirectoryExact,
} = {}) => {
  for (const dependency of [
    assertSafePath,
    syncDirectory,
    conflict,
    maybeFault,
    fileIdentity,
    sameFileIdentity,
    moveExactFile,
    moveExactDirectory,
    removeExactFile,
    removeExactDirectory,
  ]) {
    if (typeof dependency !== "function") {
      throw new TypeError("owned publication retirement dependencies must be functions");
    }
  }
  if (!ownership) return false;
  try {
    if (ownership.retirementPath) {
      return await cleanupRetiredScaffold({
        root,
        ownership,
        assertSafePath,
        syncDirectory,
        maybeFault,
        fileIdentity,
        removeExactFile,
        removeExactDirectory,
      });
    }
    const {
      containerPath,
      containerIdentity,
      markerPath,
      markerIdentity,
      anchorPath,
      parentPath,
      containerPrefix,
    } = ownership;
    await assertSafePath(root, containerPath, { targetMayBeMissing: false });
    await assertSafePath(root, markerPath, { targetMayBeMissing: false });
    const [container, marker, contents] = await Promise.all([
      fs.lstat(containerPath, { bigint: true }),
      fs.lstat(markerPath, { bigint: true }),
      fs.readdir(containerPath),
    ]);
    const currentContainerIdentity = fileIdentity(container);
    const currentMarkerIdentity = fileIdentity(marker);
    if (!container.isDirectory() || container.isSymbolicLink()
      || !marker.isFile() || marker.isSymbolicLink()
      || anchorPath !== null
      || contents.length !== 1 || contents[0] !== path.basename(markerPath)
      || !containerIdentity || !sameCandidateObject(containerIdentity, currentContainerIdentity)
      || !markerIdentity || !sameFileIdentity(markerIdentity, currentMarkerIdentity)
      || typeof containerPrefix !== "string" || !path.basename(containerPath).startsWith(containerPrefix)) {
      return false;
    }
    const activeSuffix = path.basename(containerPath).slice(containerPrefix.length);
    const containerToken = objectToken(currentContainerIdentity);
    const markerToken = objectToken(currentMarkerIdentity);
    const retirementPath = path.join(
      parentPath,
      `${retirementPrefixFor(containerPrefix)}${activeSuffix}-${containerToken}-${markerToken}`,
    );
    await assertSafePath(root, retirementPath, { targetMayBeMissing: true });
    await maybeFault("before_owned_candidate_marker_retire", Object.freeze({
      markerPath,
      markerIdentity: currentMarkerIdentity,
      retirementPath,
    }));
    const moveMarker = marker.isDirectory() ? moveExactDirectory : moveExactFile;
    await moveMarker(markerPath, retirementPath, {
      expectedIdentity: currentMarkerIdentity,
      root,
    });
    await syncDirectory(parentPath);
    const movedMarker = await fs.lstat(retirementPath, { bigint: true });
    const retirementIdentity = fileIdentity(movedMarker);
    if ((!movedMarker.isFile() && !movedMarker.isDirectory()) || movedMarker.isSymbolicLink()
      || (movedMarker.isFile() && Number(movedMarker.size) !== 0)
      || objectToken(retirementIdentity) !== markerToken) return false;
    await maybeFault("after_owned_candidate_marker_retire", Object.freeze({
      markerPath,
      retirementPath,
      retirementIdentity,
    }));
    return await cleanupRetiredScaffold({
      root,
      ownership: Object.freeze({
        retirementPath,
        retirementIdentity,
        containerPath,
        containerToken,
        parentPath,
      }),
      assertSafePath,
      syncDirectory,
      maybeFault,
      fileIdentity,
      removeExactFile,
      removeExactDirectory,
    });
  } catch (error) {
    if (error?.simulateProcessCrash === true) throw error;
    // The published namespace has already been independently verified before
    // callers enter this terminal cleanup. Leaving an owner-proven private
    // scaffold for the next prepare is safer than turning that publication
    // into a false failure or guessing at an unknown replacement.
    return false;
  }
};
