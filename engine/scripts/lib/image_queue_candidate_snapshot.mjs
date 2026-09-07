import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import {
  IMAGE_SHEET_ORDER,
  isBuiltinGenerationLimit,
} from "./pipeline-runtime/prompt-context.mjs";
import { hasExactKeys, sha256 } from "./pipeline-runtime/runtime-core.mjs";

const SNAPSHOT_VERSION = 1;
const SNAPSHOT_DIRECTORY = "冻结候选";
const MAX_CANDIDATES = 50_000;
const MAX_ANALYSIS_CONCURRENCY = 12;
const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;
const RUN_ID_PATTERN = /^builtin-run-[a-f0-9]{32}$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const KEY_PATTERN = /^[^\\/\u0000-\u001f\u007f]{1,200}$/u;
const COMPLETION_POLICIES = new Set(["incremental", "rebuild"]);
const INTEGRITY_STATES = new Set(["clear", "integrity_blocked"]);
const SNAPSHOT_KEYS = Object.freeze([
  "version",
  "runId",
  "batchConfirmedAt",
  "batchFingerprint",
  "completionPolicy",
  "generationLimit",
  "enabledSheets",
  "analysisConcurrency",
  "createdAt",
  "candidateFingerprint",
  "candidates",
]);
const CANDIDATE_KEYS = Object.freeze([
  "key",
  "assetFingerprint",
  "assetInputFingerprint",
  "hasValidCurrentImage",
  "integrityState",
]);

const fail = (code, message, cause) => {
  throw new FrozenCandidateSnapshotError(code, message, cause === undefined ? {} : { cause });
};

const canonicalTimestamp = (value) => typeof value === "string"
  && value.length <= 64
  && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value;

const normalizedEnabledSheets = (enabledSheets) => (
  Array.isArray(enabledSheets)
    ? IMAGE_SHEET_ORDER.filter((sheetName) => enabledSheets.includes(sheetName))
    : []
);

const validateCandidates = (candidates) => {
  if (!Array.isArray(candidates) || candidates.length > MAX_CANDIDATES) {
    fail(
      "INVALID_FROZEN_CANDIDATE_SNAPSHOT",
      "冻结候选必须是不超过 50000 项的数组",
    );
  }
  const keys = new Set();
  return Object.freeze(candidates.map((candidate) => {
    if (!hasExactKeys(candidate, CANDIDATE_KEYS)
      || typeof candidate.key !== "string"
      || !KEY_PATTERN.test(candidate.key)
      || keys.has(candidate.key)
      || !SHA256_PATTERN.test(candidate.assetFingerprint)
      || !SHA256_PATTERN.test(candidate.assetInputFingerprint)
      || typeof candidate.hasValidCurrentImage !== "boolean"
      || !INTEGRITY_STATES.has(candidate.integrityState)) {
      fail(
        "INVALID_FROZEN_CANDIDATE_SNAPSHOT",
        `冻结候选身份无效：${String(candidate?.key ?? "未知资产")}`,
      );
    }
    keys.add(candidate.key);
    return Object.freeze({
      key: candidate.key,
      assetFingerprint: candidate.assetFingerprint,
      assetInputFingerprint: candidate.assetInputFingerprint,
      hasValidCurrentImage: candidate.hasValidCurrentImage,
      integrityState: candidate.integrityState,
    });
  }));
};

const snapshotIdentity = (snapshot) => JSON.stringify({
  version: snapshot.version,
  runId: snapshot.runId,
  batchConfirmedAt: snapshot.batchConfirmedAt,
  batchFingerprint: snapshot.batchFingerprint,
  completionPolicy: snapshot.completionPolicy,
  generationLimit: snapshot.generationLimit,
  enabledSheets: snapshot.enabledSheets,
  analysisConcurrency: snapshot.analysisConcurrency,
  candidateFingerprint: snapshot.candidateFingerprint,
  candidates: snapshot.candidates,
});

const serializeSnapshot = (snapshot) => Buffer.from(
  `${JSON.stringify(snapshot, null, 2)}\n`,
  "utf8",
);

const sameFileIdentity = (left, right) => left.dev === right.dev
  && left.ino === right.ino
  && left.size === right.size
  && left.mtimeNs === right.mtimeNs
  && left.ctimeNs === right.ctimeNs
  && left.mode === right.mode;

const assertRegularSnapshotFile = (stat, target) => {
  if (!stat.isFile() || stat.isSymbolicLink()) {
    fail(
      "FROZEN_CANDIDATE_SNAPSHOT_NOT_REGULAR",
      `冻结候选快照不是普通文件：${target}`,
    );
  }
  if (stat.size <= 0n || stat.size > BigInt(MAX_SNAPSHOT_BYTES)) {
    fail(
      "FROZEN_CANDIDATE_SNAPSHOT_TOO_LARGE",
      `冻结候选快照大小无效：${target}`,
    );
  }
};

const readStableSnapshotBytes = async (target) => {
  const before = await fs.lstat(target, { bigint: true });
  assertRegularSnapshotFile(before, target);
  const handle = await fs.open(target, "r");
  try {
    const opened = await handle.stat({ bigint: true });
    assertRegularSnapshotFile(opened, target);
    if (!sameFileIdentity(before, opened)) {
      fail(
        "FROZEN_CANDIDATE_SNAPSHOT_CHANGED",
        `冻结候选快照在打开前发生变化：${target}`,
      );
    }
    const bytes = await handle.readFile();
    const after = await handle.stat({ bigint: true });
    const pathAfter = await fs.lstat(target, { bigint: true });
    assertRegularSnapshotFile(after, target);
    assertRegularSnapshotFile(pathAfter, target);
    if (!sameFileIdentity(opened, after) || !sameFileIdentity(after, pathAfter)) {
      fail(
        "FROZEN_CANDIDATE_SNAPSHOT_CHANGED",
        `冻结候选快照在读取期间发生变化：${target}`,
      );
    }
    return bytes;
  } finally {
    await handle.close();
  }
};

const parseStrictSnapshot = (bytes, target) => {
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    fail(
      "INVALID_FROZEN_CANDIDATE_SNAPSHOT",
      `冻结候选快照不是有效 JSON：${target}`,
      error,
    );
  }
  const snapshot = validateFrozenCandidateSnapshot(parsed);
  if (!bytes.equals(serializeSnapshot(snapshot))) {
    fail(
      "INVALID_FROZEN_CANDIDATE_SNAPSHOT",
      `冻结候选快照不是规范 JSON：${target}`,
    );
  }
  return snapshot;
};

const assertSnapshotDirectory = async (directory) => {
  await fs.mkdir(directory, { recursive: true });
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    fail(
      "UNSAFE_FROZEN_CANDIDATE_PATH",
      `冻结候选目录不是普通目录：${directory}`,
    );
  }
};

const installSnapshotWithoutOverwrite = async (target, bytes) => {
  const directory = path.dirname(target);
  await assertSnapshotDirectory(directory);
  const temporary = path.join(
    directory,
    `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let handle = null;
  try {
    handle = await fs.open(temporary, "wx", 0o600);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.link(temporary, target);
    return true;
  } catch (error) {
    if (error?.code === "EEXIST") return false;
    throw error;
  } finally {
    await handle?.close().catch(() => {});
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
};

export class FrozenCandidateSnapshotError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = "FrozenCandidateSnapshotError";
    this.code = code;
  }
}

export const frozenCandidateSnapshotPath = (builtinGenerationRoot, runId) => {
  if (typeof builtinGenerationRoot !== "string"
    || !path.isAbsolute(builtinGenerationRoot)
    || !RUN_ID_PATTERN.test(runId)) {
    fail(
      "UNSAFE_FROZEN_CANDIDATE_PATH",
      "冻结候选根路径或 runId 无效",
    );
  }
  const root = path.resolve(builtinGenerationRoot);
  const target = path.resolve(root, SNAPSHOT_DIRECTORY, `${runId}.v1.json`);
  const relative = path.relative(root, target);
  if (!relative || path.isAbsolute(relative) || relative === ".."
    || relative.startsWith(`..${path.sep}`)) {
    fail(
      "UNSAFE_FROZEN_CANDIDATE_PATH",
      "冻结候选快照路径越出可信根目录",
    );
  }
  return target;
};

export const makeFrozenCandidateFingerprint = (candidates) => {
  const normalized = validateCandidates(candidates);
  return sha256(JSON.stringify({
    version: SNAPSHOT_VERSION,
    candidates: normalized.map((candidate) => [
      candidate.key,
      candidate.assetFingerprint,
      candidate.assetInputFingerprint,
      candidate.hasValidCurrentImage,
      candidate.integrityState,
    ]),
  }));
};

export const validateFrozenCandidateSnapshot = (value) => {
  if (!hasExactKeys(value, SNAPSHOT_KEYS)
    || value.version !== SNAPSHOT_VERSION
    || !RUN_ID_PATTERN.test(value.runId)
    || !canonicalTimestamp(value.batchConfirmedAt)
    || !SHA256_PATTERN.test(value.batchFingerprint)
    || !COMPLETION_POLICIES.has(value.completionPolicy)
    || !isBuiltinGenerationLimit(value.generationLimit)
    || !Array.isArray(value.enabledSheets)
    || value.enabledSheets.length === 0
    || new Set(value.enabledSheets).size !== value.enabledSheets.length
    || JSON.stringify(value.enabledSheets) !== JSON.stringify(normalizedEnabledSheets(value.enabledSheets))
    || !Number.isSafeInteger(value.analysisConcurrency)
    || value.analysisConcurrency < 1
    || value.analysisConcurrency > MAX_ANALYSIS_CONCURRENCY
    || !canonicalTimestamp(value.createdAt)
    || !SHA256_PATTERN.test(value.candidateFingerprint)) {
    fail(
      "INVALID_FROZEN_CANDIDATE_SNAPSHOT",
      "冻结候选快照头部合同无效",
    );
  }
  const candidates = validateCandidates(value.candidates);
  const candidateFingerprint = makeFrozenCandidateFingerprint(candidates);
  if (candidateFingerprint !== value.candidateFingerprint) {
    fail(
      "INVALID_FROZEN_CANDIDATE_SNAPSHOT",
      "冻结候选快照候选指纹不一致",
    );
  }
  return Object.freeze({
    version: SNAPSHOT_VERSION,
    runId: value.runId,
    batchConfirmedAt: value.batchConfirmedAt,
    batchFingerprint: value.batchFingerprint,
    completionPolicy: value.completionPolicy,
    generationLimit: value.generationLimit,
    enabledSheets: Object.freeze([...value.enabledSheets]),
    analysisConcurrency: value.analysisConcurrency,
    createdAt: value.createdAt,
    candidateFingerprint,
    candidates,
  });
};

export const readFrozenCandidateSnapshot = async ({ builtinGenerationRoot, runId }) => {
  const target = frozenCandidateSnapshotPath(builtinGenerationRoot, runId);
  const bytes = await readStableSnapshotBytes(target);
  return parseStrictSnapshot(bytes, target);
};

const readSettledCreation = async (input) => {
  // Publishing a hard link and retiring its temporary name changes ctime.
  // Concurrent creators may observe that transition; each retry still requires
  // one wholly stable read and the caller checks the complete proposed identity.
  for (let attempt = 0; ; attempt++) {
    try { return await readFrozenCandidateSnapshot(input); }
    catch (error) {
      if (error?.code !== "FROZEN_CANDIDATE_SNAPSHOT_CHANGED" || attempt === 2) throw error;
    }
  }
};

export const createOrReadFrozenCandidateSnapshot = async ({
  builtinGenerationRoot,
  runId,
  batchConfirmedAt,
  batchFingerprint,
  completionPolicy,
  generationLimit,
  enabledSheets,
  analysisConcurrency,
  createdAt = new Date().toISOString(),
  candidates,
}) => {
  const normalizedCandidates = validateCandidates(candidates);
  const proposed = validateFrozenCandidateSnapshot({
    version: SNAPSHOT_VERSION,
    runId,
    batchConfirmedAt,
    batchFingerprint,
    completionPolicy,
    generationLimit,
    enabledSheets,
    analysisConcurrency,
    createdAt,
    candidateFingerprint: makeFrozenCandidateFingerprint(normalizedCandidates),
    candidates: normalizedCandidates,
  });
  const target = frozenCandidateSnapshotPath(builtinGenerationRoot, runId);
  const bytes = serializeSnapshot(proposed);
  if (bytes.length > MAX_SNAPSHOT_BYTES) {
    fail(
      "FROZEN_CANDIDATE_SNAPSHOT_TOO_LARGE",
      "冻结候选快照超过 64 MiB 上限",
    );
  }
  let existing;
  try {
    existing = await readSettledCreation({ builtinGenerationRoot, runId });
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  if (!existing) {
    await installSnapshotWithoutOverwrite(target, bytes);
    existing = await readSettledCreation({ builtinGenerationRoot, runId });
  }
  if (snapshotIdentity(existing) !== snapshotIdentity(proposed)) {
    fail(
      "FROZEN_CANDIDATE_SNAPSHOT_MISMATCH",
      `runId 已存在不同的冻结候选快照：${runId}`,
    );
  }
  return existing;
};

export const assertFrozenCandidateItemsCurrent = (snapshot, items) => {
  const normalized = validateFrozenCandidateSnapshot(snapshot);
  if (!Array.isArray(items) || items.length !== normalized.candidates.length) {
    fail(
      "FROZEN_CANDIDATE_ITEMS_CHANGED",
      "当前候选数量与冻结快照不一致",
    );
  }
  for (let index = 0; index < normalized.candidates.length; index += 1) {
    const frozen = normalized.candidates[index];
    const current = items[index];
    if (!current || typeof current !== "object" || Array.isArray(current)
      || current.key !== frozen.key
      || current.assetFingerprint !== frozen.assetFingerprint
      || current.assetInputFingerprint !== frozen.assetInputFingerprint) {
      fail(
        "FROZEN_CANDIDATE_ITEMS_CHANGED",
        `当前候选身份或顺序已变化：${frozen.key}`,
      );
    }
  }
  return true;
};
