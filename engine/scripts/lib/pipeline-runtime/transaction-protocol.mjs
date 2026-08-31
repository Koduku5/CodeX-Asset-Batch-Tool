import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  classifyTransientPipelineLockOwner,
  publishJsonExclusive,
} from "./lock-protocol.mjs";
import { syncDirectoryBestEffort, writeJsonAtomic } from "./runtime-core.mjs";
import { createTransactionPathSafety } from "./transaction-protocol/path-safety.mjs";
import { createTransactionOperations } from "./transaction-protocol/operations.mjs";
import {
  PIPELINE_TRANSACTION_GUARD_NAME,
  withPipelineTransactionGuard,
} from "./transaction-protocol/guard.mjs";
import { screenplayStoragePaths } from "../project-storage-layout.mjs";

export const PIPELINE_TRANSACTION_PROTOCOL_VERSION = 1;

const JOURNAL_NAME = ".pipeline.transaction.json";
const STAGE_ROOT_NAME = ".pipeline-transactions";
const MAX_JOURNAL_BYTES = 16 * 1024 * 1024;
const TOKEN_PATTERN = /^[a-f0-9]{32}$/u;
const HASH_PATTERN = /^[a-f0-9]{64}$/u;
const PHASES = new Set(["prepared", "committing", "committed", "rolling_back"]);
const currentProcessStartTime = new Date(Date.now() - process.uptime() * 1000).toISOString();

export class PipelineTransactionProtocolError extends Error {
  constructor(message) {
    super(message);
    this.name = "PipelineTransactionProtocolError";
    this.code = "PIPELINE_TRANSACTION_PROTOCOL";
  }
}

const fail = (message) => {
  throw new PipelineTransactionProtocolError(message);
};

const {
  assertOrdinaryDirectory,
  assertSafeCacheRoot,
  parseRelativePath,
  safeJournalPath,
} = createTransactionPathSafety({
  fail,
  journalName: JOURNAL_NAME,
  stageRootName: STAGE_ROOT_NAME,
});

const portableRelative = (root, target) => path.relative(root, target).split(path.sep).join("/");

const overlapsProtocolPath = (relative, reserved) => {
  const key = relative.toLocaleLowerCase();
  const reservedKey = reserved.toLocaleLowerCase();
  return key === reservedKey || key.startsWith(`${reservedKey}/`);
};

const transactionLayout = (cacheRoot) => {
  const storage = screenplayStoragePaths(cacheRoot);
  const journalRelative = portableRelative(cacheRoot, storage.transactionJournal);
  const stageRootRelative = portableRelative(cacheRoot, storage.transactionStages);
  const guardRelative = portableRelative(cacheRoot, storage.transactionGuard);
  const safety = createTransactionPathSafety({
    fail,
    journalName: journalRelative,
    stageRootName: stageRootRelative,
  });
  return {
    journalPath: storage.transactionJournal,
    journalRelative,
    stageRoot: storage.transactionStages,
    stageRootRelative,
    guardRelative,
    reservedPaths: [journalRelative, stageRootRelative, guardRelative],
    safety,
  };
};

const isReservedTarget = (layout, relative) => layout.reservedPaths.some(
  (reserved) => overlapsProtocolPath(relative, reserved)
);

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");

const writeBytesFsync = async (filePath, value) => {
  const handle = await fs.open(filePath, "wx", 0o600);
  try {
    await handle.writeFile(value);
    await handle.sync();
  } finally {
    await handle.close();
  }
};

const replaceBytesAtomic = async (target, value, label) => {
  const parent = path.dirname(target);
  await fs.mkdir(parent, { recursive: true });
  await assertOrdinaryDirectory(parent, "Transaction target parent");
  const temporary = path.join(parent, `.${path.basename(target)}.${label}.${process.pid}.${crypto.randomUUID()}.tmp`);
  let handle;
  try {
    handle = await fs.open(temporary, "wx", 0o600);
    await handle.writeFile(value);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rename(temporary, target);
    await syncDirectoryBestEffort(parent);
  } catch (error) {
    await handle?.close().catch(() => {});
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
};

const unlinkDurable = async (target) => {
  try {
    await fs.unlink(target);
    await syncDirectoryBestEffort(path.dirname(target));
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
};

const unlinkJournalIfOwned = async (cacheRoot, expectedToken) => {
  const current = await readJournal(cacheRoot);
  if (current === null) return false;
  if (current?.token !== expectedToken) {
    fail("Pipeline transaction journal changed during cleanup");
  }
  await unlinkDurable(transactionLayout(cacheRoot).journalPath);
  return true;
};

const readExistingFile = async (target, label) => {
  let stat;
  try {
    stat = await fs.lstat(target);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) fail(`${label} is not an ordinary file: ${target}`);
  return fs.readFile(target);
};

const validateSnapshot = (entry, prefix) => {
  const exists = entry[`${prefix}Exists`];
  const snapshot = entry[prefix];
  const hash = entry[`${prefix}Sha256`];
  if (typeof exists !== "boolean") fail(`Transaction entry ${prefix}Exists is invalid`);
  if (exists) {
    if (typeof snapshot !== "string" || !HASH_PATTERN.test(hash ?? "")) {
      fail(`Transaction entry ${prefix} snapshot is invalid`);
    }
  } else if (snapshot !== null || hash !== null) {
    fail(`Transaction entry absent ${prefix} snapshot must use null fields`);
  }
};

const validateJournal = async (cacheRoot, journal) => {
  if (!journal || typeof journal !== "object" || Array.isArray(journal)
    || journal.protocolVersion !== PIPELINE_TRANSACTION_PROTOCOL_VERSION
    || !TOKEN_PATTERN.test(journal.token ?? "")
    || typeof journal.kind !== "string" || !journal.kind.trim()
    || !PHASES.has(journal.phase)
    || !Number.isInteger(journal.appliedCount) || journal.appliedCount < 0
    || !Array.isArray(journal.entries)) {
    fail("Pipeline transaction journal structure is invalid");
  }
  const layout = transactionLayout(cacheRoot);
  const expectedStage = `${layout.stageRootRelative}/${journal.token}`;
  if (journal.stageDir !== expectedStage || journal.appliedCount > journal.entries.length) {
    fail("Pipeline transaction journal stage or applied count is invalid");
  }
  const stage = await safeJournalPath(cacheRoot, expectedStage, "stageDir");
  const targets = new Set();
  const snapshots = new Set();
  const entries = [];
  for (const rawEntry of journal.entries) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      fail("Pipeline transaction entry is invalid");
    }
    validateSnapshot(rawEntry, "before");
    validateSnapshot(rawEntry, "after");
    const target = await safeJournalPath(cacheRoot, rawEntry.target, "target");
    const targetKey = rawEntry.target.toLocaleLowerCase();
    parseRelativePath(rawEntry.target, "target");
    if (isReservedTarget(layout, rawEntry.target) || targets.has(targetKey)) {
      fail(`Pipeline transaction contains a duplicate or reserved target: ${rawEntry.target}`);
    }
    targets.add(targetKey);
    for (const prefix of ["before", "after"]) {
      if (!rawEntry[`${prefix}Exists`]) continue;
      const parts = parseRelativePath(rawEntry[prefix], prefix);
      const expectedPrefix = parseRelativePath(expectedStage, "stageDir");
      if (parts.length !== expectedPrefix.length + 1
        || expectedPrefix.some((part, index) => parts[index] !== part)) {
        fail(`Transaction ${prefix} snapshot is outside its stage directory`);
      }
      const snapshotKey = rawEntry[prefix].toLocaleLowerCase();
      if (snapshots.has(snapshotKey)) fail("Pipeline transaction reuses a snapshot path");
      snapshots.add(snapshotKey);
      await safeJournalPath(cacheRoot, rawEntry[prefix], prefix);
    }
    entries.push({ ...rawEntry, targetPath: target });
  }
  return { journal, stage, stageRelative: expectedStage, entries, expectedSnapshots: snapshots };
};

const readJournal = async (cacheRoot) => {
  const journalPath = transactionLayout(cacheRoot).journalPath;
  let stat;
  try {
    stat = await fs.lstat(journalPath);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1 || stat.size > MAX_JOURNAL_BYTES) {
    fail("Pipeline transaction journal is not a safe bounded file");
  }
  const raw = await fs.readFile(journalPath);
  try {
    return JSON.parse(raw.toString("utf8").replace(/^\uFEFF/u, ""));
  } catch (error) {
    fail(`Pipeline transaction journal is not valid JSON: ${error.message}`);
  }
};

const inspectStage = async ({ stage, stageRelative, expectedSnapshots }) => {
  let items;
  try {
    items = await fs.readdir(stage, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  const actual = [];
  for (const item of items) {
    const relative = `${stageRelative}/${item.name}`;
    if (!item.isFile() || item.isSymbolicLink() || !expectedSnapshots.has(relative.toLocaleLowerCase())) {
      fail(`Transaction stage contains unknown content: ${item.name}`);
    }
    actual.push(path.join(stage, item.name));
  }
  return actual;
};

const readSnapshot = async (cacheRoot, state, entry, prefix) => {
  const snapshotPath = await safeJournalPath(cacheRoot, entry[prefix], prefix);
  const value = await readExistingFile(snapshotPath, `Transaction ${prefix} snapshot`);
  if (value === null || sha256(value) !== entry[`${prefix}Sha256`]) {
    fail(`Transaction ${prefix} snapshot fingerprint mismatch: ${entry.target}`);
  }
  return value;
};

const targetMatches = async (entry, prefix) => {
  const value = await readExistingFile(entry.targetPath, "Transaction target");
  if (!entry[`${prefix}Exists`]) return value === null;
  return value !== null && sha256(value) === entry[`${prefix}Sha256`];
};

const assertTargetsKnown = async (entries) => {
  for (const entry of entries) {
    if (!await targetMatches(entry, "before") && !await targetMatches(entry, "after")) {
      fail(`Transaction target has unknown third-state content: ${entry.target}`);
    }
  }
};

const dependenciesFor = (options = {}) => ({
  classifyOwner: options.classifyOwner ?? classifyTransientPipelineLockOwner,
  tokenFactory: options.tokenFactory ?? (() => crypto.randomBytes(16).toString("hex")),
  now: options.now ?? (() => new Date().toISOString()),
  beforeJournalWrite: options.beforeJournalWrite ?? null,
  onEvent: options.onEvent ?? null,
});
const normalizeOperations = createTransactionOperations({ fail, hashPattern: HASH_PATTERN });

const updateJournal = async (cacheRoot, journal, dependencies) => {
  journal.updatedAt = dependencies.now();
  await dependencies.beforeJournalWrite?.(journal);
  await writeJsonAtomic(transactionLayout(cacheRoot).journalPath, journal);
};

const restoreBefore = async (cacheRoot, state, dependencies) => {
  await inspectStage(state);
  await assertTargetsKnown(state.entries);
  state.journal.phase = "rolling_back";
  await updateJournal(cacheRoot, state.journal, dependencies);
  for (const entry of [...state.entries].reverse()) {
    if (await targetMatches(entry, "before")) continue;
    if (!await targetMatches(entry, "after")) {
      fail(`Transaction target changed during rollback: ${entry.target}`);
    }
    if (entry.beforeExists) {
      await replaceBytesAtomic(
        entry.targetPath,
        await readSnapshot(cacheRoot, state, entry, "before"),
        "rollback",
      );
    } else {
      await unlinkDurable(entry.targetPath);
    }
  }
  if (!(await Promise.all(state.entries.map((entry) => targetMatches(entry, "before")))).every(Boolean)) {
    fail("Transaction target verification failed after rollback");
  }
};

const cleanupTransaction = async (cacheRoot, state, dependencies) => {
  const actual = await inspectStage(state);
  await dependencies.onEvent?.("before-cleanup", { journal: state.journal });
  for (const item of actual) await fs.unlink(item);
  if (actual.length) await syncDirectoryBestEffort(state.stage);
  try {
    await fs.rmdir(state.stage);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  await unlinkJournalIfOwned(cacheRoot, state.journal.token);
  try {
    const stageRoot = transactionLayout(cacheRoot).stageRoot;
    await fs.rmdir(stageRoot);
    await syncDirectoryBestEffort(path.dirname(stageRoot));
  } catch (error) {
    if (error?.code !== "ENOENT" && error?.code !== "ENOTEMPTY") throw error;
  }
};

const recoverPendingTransactionUnlocked = async (cacheRoot, options = {}) => {
  const journal = await readJournal(cacheRoot);
  if (journal === null) return false;
  const state = await validateJournal(cacheRoot, journal);
  await inspectStage(state);
  if (journal.phase === "committed") {
    const afterMatches = await Promise.all(state.entries.map((entry) => targetMatches(entry, "after")));
    if (!afterMatches.every(Boolean)) {
      fail("Committed transaction targets do not all match their after fingerprints");
    }
    await cleanupTransaction(cacheRoot, state, dependenciesFor(options));
    return true;
  }
  const dependencies = dependenciesFor(options);
  const ownerState = await dependencies.classifyOwner({
    ...journal,
    protocolVersion: 2,
    leaseMode: "transient",
  });
  const currentOwner = journal.processId === process.pid && journal.processStartTime === currentProcessStartTime && typeof journal.host === "string" && journal.host.toLocaleLowerCase() === os.hostname().toLocaleLowerCase();
  if (ownerState !== "dead" && ownerState !== "identity_mismatch" && !(ownerState === "alive" && currentOwner)) {
    fail(ownerState === "alive"
      ? `Pipeline transaction is still owned by a live process: ${journal.kind}`
      : "Pipeline transaction owner identity cannot be verified");
  }
  await restoreBefore(cacheRoot, state, dependencies);
  await cleanupTransaction(cacheRoot, state, dependencies);
  return true;
};

export const recoverPendingTransaction = async (cacheRootValue, options = {}) => {
  const cacheRoot = await assertSafeCacheRoot(cacheRootValue);
  return withPipelineTransactionGuard(
    cacheRoot,
    () => recoverPendingTransactionUnlocked(cacheRoot, options),
    { onBusy: options.onGuardBusy },
  );
};

/**
 * Recovers an interrupted transaction and keeps the transaction guard while a
 * caller captures a related read snapshot. This prevents readers from seeing
 * the middle of a multi-file commit that starts immediately after recovery.
 */
export const withRecoveredPipelineTransactionSnapshot = async (
  cacheRootValue,
  operation,
  options = {},
) => {
  if (typeof operation !== "function") {
    throw new TypeError("Pipeline transaction snapshot operation must be a function");
  }
  const cacheRoot = await assertSafeCacheRoot(cacheRootValue);
  return withPipelineTransactionGuard(
    cacheRoot,
    async () => {
      await recoverPendingTransactionUnlocked(cacheRoot, options);
      return operation(cacheRoot);
    },
    { onBusy: options.onGuardBusy },
  );
};

const removeOwnStage = async (stage, createdFiles) => {
  for (const item of createdFiles) await fs.rm(item, { force: true }).catch(() => {});
  await fs.rmdir(stage).catch(() => {});
};

const transactionalCommitJsonUnlocked = async (cacheRoot, kind, values, options = {}) => {
  if (typeof kind !== "string" || !kind.trim()) fail("Transaction kind is required");
  const dependencies = dependenciesFor(options);
  await recoverPendingTransactionUnlocked(cacheRoot, options);
  const operations = normalizeOperations(values, options);
  if (!operations.length) fail("Transaction must contain at least one target");
  const targets = [];
  const seen = new Set();
  for (const operation of operations) {
    const layout = transactionLayout(cacheRoot);
    const resolved = await layout.safety.targetFromInput(cacheRoot, operation.target);
    if (isReservedTarget(layout, resolved.relative)) {
      fail(`Transaction target overlaps protocol state: ${resolved.relative}`);
    }
    const key = resolved.relative.toLocaleLowerCase();
    if (seen.has(key)) fail(`Transaction contains duplicate target: ${resolved.relative}`);
    seen.add(key);
    targets.push({ ...operation, ...resolved });
  }

  const layout = transactionLayout(cacheRoot);
  await layout.safety.rejectOrphanedStageContent(cacheRoot);
  const token = dependencies.tokenFactory();
  if (!TOKEN_PATTERN.test(token)) fail("Transaction token must be 32 lowercase hexadecimal characters");
  const stageRelative = `${layout.stageRootRelative}/${token}`;
  const stageRoot = layout.stageRoot;
  try {
    await fs.mkdir(stageRoot, { recursive: true });
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  await assertOrdinaryDirectory(stageRoot, "Transaction stage root");
  const stage = path.join(stageRoot, token);
  await fs.mkdir(stage);
  await assertOrdinaryDirectory(stage, "Transaction stage directory");
  const createdFiles = [];
  const entries = [];
  try {
    for (const [index, operation] of targets.entries()) {
      const before = await readExistingFile(operation.target, "Transaction target");
      if (Object.hasOwn(operation, "expectedBeforeExists")
        && ((before !== null) !== operation.expectedBeforeExists
          || (before !== null && sha256(before) !== operation.expectedBeforeSha256))) {
        fail(`Transaction target changed since the caller snapshot: ${operation.relative}`);
      }
      const beforeName = before === null ? null : `${String(index).padStart(4, "0")}.before`;
      const afterName = operation.after === null ? null : `${String(index).padStart(4, "0")}.after`;
      if (beforeName) {
        const snapshot = path.join(stage, beforeName);
        await writeBytesFsync(snapshot, before);
        createdFiles.push(snapshot);
      }
      if (afterName) {
        const snapshot = path.join(stage, afterName);
        await writeBytesFsync(snapshot, operation.after);
        createdFiles.push(snapshot);
      }
      entries.push({
        target: operation.relative,
        beforeExists: before !== null,
        before: beforeName ? `${stageRelative}/${beforeName}` : null,
        beforeSha256: before === null ? null : sha256(before),
        afterExists: operation.after !== null,
        after: afterName ? `${stageRelative}/${afterName}` : null,
        afterSha256: operation.after === null ? null : sha256(operation.after),
      });
    }
    await syncDirectoryBestEffort(stage);
  } catch (error) {
    await removeOwnStage(stage, createdFiles);
    await fs.rmdir(stageRoot).catch(() => {});
    throw error;
  }

  const now = dependencies.now();
  const journal = {
    protocolVersion: PIPELINE_TRANSACTION_PROTOCOL_VERSION,
    token,
    kind,
    phase: "prepared",
    createdAt: now,
    updatedAt: now,
    processId: process.pid,
    processStartTime: currentProcessStartTime,
    host: os.hostname(),
    stageDir: stageRelative,
    appliedCount: 0,
    entries,
  };
  try {
    await publishJsonExclusive(layout.journalPath, journal);
    await syncDirectoryBestEffort(path.dirname(layout.journalPath));
  } catch (error) {
    await removeOwnStage(stage, createdFiles);
    throw error;
  }

  const state = await validateJournal(cacheRoot, journal);
  let committed = false;
  try {
    journal.phase = "committing";
    await updateJournal(cacheRoot, journal, dependencies);
    for (const [index, entry] of state.entries.entries()) {
      if (!await targetMatches(entry, "before")) {
        fail(`Transaction target changed before commit: ${entry.target}`);
      }
      if (entry.afterExists) {
        await replaceBytesAtomic(
          entry.targetPath,
          await readSnapshot(cacheRoot, state, entry, "after"),
          "commit",
        );
      } else {
        await unlinkDurable(entry.targetPath);
      }
      journal.appliedCount = index + 1;
      await updateJournal(cacheRoot, journal, dependencies);
      await dependencies.onEvent?.("target-applied", { index, entry, journal });
    }
    const afterMatches = await Promise.all(state.entries.map((entry) => targetMatches(entry, "after")));
    if (!afterMatches.every(Boolean)) fail("Transaction target verification failed after commit writes");
    await dependencies.onEvent?.("after-verified", { journal });
    journal.phase = "committed";
    await updateJournal(cacheRoot, journal, dependencies);
    committed = true;
  } catch (error) {
    if (!committed) {
      try {
        await restoreBefore(cacheRoot, state, dependencies);
        await cleanupTransaction(cacheRoot, state, dependencies);
      } catch (rollbackError) {
        if (error && typeof error === "object") error.rollbackError = rollbackError;
      }
    }
    throw error;
  }

  try {
    await dependencies.onEvent?.("committed", { journal });
    await cleanupTransaction(cacheRoot, state, dependencies);
  } catch {
    // The durable commit point has passed. A later recovery only retries cleanup.
  }
};

export const transactionalCommitJson = async (cacheRootValue, kind, values, options = {}) => {
  const cacheRoot = await assertSafeCacheRoot(cacheRootValue);
  return withPipelineTransactionGuard(
    cacheRoot,
    () => transactionalCommitJsonUnlocked(cacheRoot, kind, values, options),
    {
      onBusy: options.onGuardBusy,
      suppressReleaseErrorAfterSuccess: true,
    },
  );
};
