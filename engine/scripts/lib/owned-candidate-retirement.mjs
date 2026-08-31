import fs from "node:fs/promises";

/** Replay terminal removal of one already-retired owner scaffold. */
export const cleanupRetiredCandidateScaffold = async ({
  root,
  ownership,
  assertSafePath,
  syncDirectory,
  maybeFault,
  fileIdentity,
  sameFileIdentity,
  objectToken,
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
    || !sameFileIdentity(retirementIdentity, currentRetirementIdentity)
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
