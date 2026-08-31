import fs from "node:fs/promises";
import path from "node:path";

const samePath = (left, right) => (
  process.platform === "win32"
    ? left.toLocaleLowerCase() === right.toLocaleLowerCase()
    : left === right
);

export const createTransactionPathSafety = ({
  fail,
  journalName,
  stageRootName,
}) => {
  const journalParts = journalName.split("/");
  const stageRootParts = stageRootName.split("/");
  const beginsWith = (parts, prefix) => prefix.length <= parts.length
    && prefix.every((part, index) => parts[index] === part);
  const assertOrdinaryDirectory = async (directory, label) => {
    let stat;
    try {
      stat = await fs.lstat(directory);
    } catch (error) {
      if (error?.code === "ENOENT") fail(`${label} does not exist: ${directory}`);
      throw error;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      fail(`${label} must be an ordinary directory: ${directory}`);
    }
    return fs.realpath(directory);
  };

  const assertSafeCacheRoot = (cacheRoot) => {
    if (typeof cacheRoot !== "string" || !cacheRoot.trim()) fail("Cache root is required");
    return assertOrdinaryDirectory(path.resolve(cacheRoot), "Cache root");
  };

  const parseRelativePath = (value, label) => {
    if (typeof value !== "string" || !value.trim() || value.includes("\\")) {
      fail(`${label} must be a non-empty canonical POSIX relative path`);
    }
    if (value.startsWith("/") || /^[a-zA-Z]:/u.test(value)) fail(`${label} escapes Cache`);
    const parts = value.split("/");
    if (parts.some((part) => !part || part === "." || part === "..")) {
      fail(`${label} is not canonical or escapes Cache`);
    }
    return parts;
  };

  const assertSafePathComponents = async (cacheRoot, parts, label, { finalType = null } = {}) => {
    let cursor = cacheRoot;
    for (let index = 0; index < parts.length; index += 1) {
      cursor = path.join(cursor, parts[index]);
      let stat;
      try {
        stat = await fs.lstat(cursor);
      } catch (error) {
        if (error?.code === "ENOENT") return cursor;
        throw error;
      }
      if (stat.isSymbolicLink()) fail(`${label} crosses a link or reparse point: ${cursor}`);
      const real = await fs.realpath(cursor);
      if (!samePath(real, path.resolve(cursor))) {
        fail(`${label} crosses a link or reparse point: ${cursor}`);
      }
      if (index < parts.length - 1 && !stat.isDirectory()) {
        fail(`${label} crosses a non-directory component: ${cursor}`);
      }
      if (index === parts.length - 1 && finalType === "directory" && !stat.isDirectory()) {
        fail(`${label} is not a directory: ${cursor}`);
      }
    }
    return cursor;
  };

  const safeJournalPath = async (cacheRoot, value, label, options) => {
    const parts = parseRelativePath(value, label);
    const candidate = path.join(cacheRoot, ...parts);
    const relative = path.relative(cacheRoot, candidate);
    if (!relative || relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) {
      fail(`${label} escapes Cache`);
    }
    await assertSafePathComponents(cacheRoot, parts, label, options);
    return candidate;
  };

  const targetFromInput = async (cacheRoot, value) => {
    if (typeof value !== "string" || !value.trim()) fail("Transaction target is required");
    let cursor = path.resolve(value);
    const missing = [];
    let target;
    while (target === undefined) {
      try {
        const canonical = await fs.realpath(cursor);
        target = path.join(canonical, ...missing.reverse());
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
        const parent = path.dirname(cursor);
        if (parent === cursor) fail(`Transaction target has no existing ancestor: ${value}`);
        missing.push(path.basename(cursor));
        cursor = parent;
      }
    }
    const relative = path.relative(cacheRoot, target);
    if (!relative || relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) {
      fail(`Transaction target escapes Cache: ${value}`);
    }
    const portable = relative.split(path.sep).join("/");
    const parts = parseRelativePath(portable, "target");
    if (beginsWith(parts, journalParts) || beginsWith(parts, stageRootParts)) {
      fail(`Transaction target overlaps protocol state: ${portable}`);
    }
    await assertSafePathComponents(cacheRoot, parts, "target");
    return { target, relative: portable };
  };

  const rejectOrphanedStageContent = async (cacheRoot) => {
    const stageRoot = path.join(cacheRoot, ...stageRootParts);
    let items;
    try {
      items = await fs.readdir(stageRoot);
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    if (items.length) fail("Transaction stage root contains orphaned content");
    await fs.rmdir(stageRoot);
  };

  return {
    assertOrdinaryDirectory,
    assertSafeCacheRoot,
    parseRelativePath,
    rejectOrphanedStageContent,
    safeJournalPath,
    targetFromInput,
  };
};
