import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  FrozenCandidateSnapshotError,
  assertFrozenCandidateItemsCurrent,
  createOrReadFrozenCandidateSnapshot,
  frozenCandidateSnapshotPath,
  makeFrozenCandidateFingerprint,
  readFrozenCandidateSnapshot,
  validateFrozenCandidateSnapshot,
} from "../engine/scripts/lib/image_queue_candidate_snapshot.mjs";
import { IMAGE_SHEET_ORDER } from "../engine/scripts/lib/pipeline-runtime/prompt-context.mjs";

const RUN_ID = `builtin-run-${"a".repeat(32)}`;
const BATCH_CONFIRMED_AT = "2026-08-28T02:03:04.000Z";
const CREATED_AT = "2026-08-28T02:04:05.000Z";
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);
const SHA_D = "d".repeat(64);

const candidates = () => [
  {
    key: `${IMAGE_SHEET_ORDER[0]}:001`,
    assetFingerprint: SHA_B,
    assetInputFingerprint: SHA_C,
    hasValidCurrentImage: false,
    integrityState: "clear",
  },
  {
    key: `${IMAGE_SHEET_ORDER[1]}:002`,
    assetFingerprint: SHA_C,
    assetInputFingerprint: SHA_D,
    hasValidCurrentImage: true,
    integrityState: "integrity_blocked",
  },
];

const snapshotValue = (overrides = {}) => {
  const selectedCandidates = overrides.candidates ?? candidates();
  return {
    version: 1,
    runId: RUN_ID,
    batchConfirmedAt: BATCH_CONFIRMED_AT,
    batchFingerprint: SHA_A,
    completionPolicy: "incremental",
    generationLimit: 5,
    enabledSheets: IMAGE_SHEET_ORDER.slice(0, 2),
    analysisConcurrency: 3,
    createdAt: CREATED_AT,
    candidateFingerprint: makeFrozenCandidateFingerprint(selectedCandidates),
    candidates: selectedCandidates,
    ...overrides,
  };
};

const creationInput = (root, overrides = {}) => {
  const snapshot = snapshotValue(overrides);
  const { version: _version, candidateFingerprint: _candidateFingerprint, ...input } = snapshot;
  return { builtinGenerationRoot: root, ...input };
};

const temporaryRoot = async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ka-frozen-candidates-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
};

test("frozen candidate path is derived only from an absolute trusted root and strict runId", async (t) => {
  const root = await temporaryRoot(t);
  assert.equal(
    frozenCandidateSnapshotPath(root, RUN_ID),
    path.join(root, "冻结候选", `${RUN_ID}.v1.json`),
  );
  assert.throws(
    () => frozenCandidateSnapshotPath("relative-root", RUN_ID),
    (error) => error instanceof FrozenCandidateSnapshotError
      && error.code === "UNSAFE_FROZEN_CANDIDATE_PATH",
  );
  for (const runId of [
    `builtin-run-${"A".repeat(32)}`,
    `builtin-run-${"a".repeat(31)}`,
    `../builtin-run-${"a".repeat(32)}`,
    `builtin-run-${"a".repeat(32)}.json`,
  ]) {
    assert.throws(
      () => frozenCandidateSnapshotPath(root, runId),
      { code: "UNSAFE_FROZEN_CANDIDATE_PATH" },
    );
  }
});

test("candidate fingerprint uses the shared ordered tuple SHA-256 algorithm", () => {
  const input = candidates();
  const expected = createHash("sha256").update(JSON.stringify({
    version: 1,
    candidates: input.map((candidate) => [
      candidate.key,
      candidate.assetFingerprint,
      candidate.assetInputFingerprint,
      candidate.hasValidCurrentImage,
      candidate.integrityState,
    ]),
  })).digest("hex");
  assert.equal(makeFrozenCandidateFingerprint(input), expected);
  assert.notEqual(makeFrozenCandidateFingerprint([...input].reverse()), expected);
  assert.notEqual(makeFrozenCandidateFingerprint([
    { ...input[0], hasValidCurrentImage: true },
    input[1],
  ]), expected);
  assert.notEqual(makeFrozenCandidateFingerprint([
    input[0],
    { ...input[1], integrityState: "clear" },
  ]), expected);
});

test("snapshot validator enforces exact v1 schema, canonical values and deep immutability", () => {
  const normalized = validateFrozenCandidateSnapshot(snapshotValue());
  assert.equal(Object.isFrozen(normalized), true);
  assert.equal(Object.isFrozen(normalized.enabledSheets), true);
  assert.equal(Object.isFrozen(normalized.candidates), true);
  assert.equal(Object.isFrozen(normalized.candidates[0]), true);

  assert.throws(
    () => validateFrozenCandidateSnapshot({ ...snapshotValue(), unknown: true }),
    { code: "INVALID_FROZEN_CANDIDATE_SNAPSHOT" },
  );
  assert.throws(
    () => validateFrozenCandidateSnapshot({
      ...snapshotValue(),
      batchConfirmedAt: "2026-08-28T02:03:04Z",
    }),
    { code: "INVALID_FROZEN_CANDIDATE_SNAPSHOT" },
  );
  assert.throws(
    () => validateFrozenCandidateSnapshot({
      ...snapshotValue(),
      enabledSheets: IMAGE_SHEET_ORDER.slice(0, 2).reverse(),
    }),
    { code: "INVALID_FROZEN_CANDIDATE_SNAPSHOT" },
  );
  assert.throws(
    () => validateFrozenCandidateSnapshot({
      ...snapshotValue(),
      candidateFingerprint: SHA_D,
    }),
    { code: "INVALID_FROZEN_CANDIDATE_SNAPSHOT" },
  );
  const missingCandidateField = candidates();
  delete missingCandidateField[0].integrityState;
  assert.throws(
    () => validateFrozenCandidateSnapshot({
      ...snapshotValue(),
      candidates: missingCandidateField,
    }),
    { code: "INVALID_FROZEN_CANDIDATE_SNAPSHOT" },
  );
  const duplicateCandidates = candidates();
  duplicateCandidates[1] = { ...duplicateCandidates[1], key: duplicateCandidates[0].key };
  assert.throws(
    () => makeFrozenCandidateFingerprint(duplicateCandidates),
    { code: "INVALID_FROZEN_CANDIDATE_SNAPSHOT" },
  );
});

test("create-or-read atomically creates and then reuses an immutable snapshot", async (t) => {
  const root = await temporaryRoot(t);
  const created = await createOrReadFrozenCandidateSnapshot(creationInput(root));
  const target = frozenCandidateSnapshotPath(root, RUN_ID);
  const stat = await fs.lstat(target);
  const bytesBefore = await fs.readFile(target);
  assert.equal(stat.isFile(), true);
  assert.equal(stat.isSymbolicLink(), false);
  assert.deepEqual(await readFrozenCandidateSnapshot({
    builtinGenerationRoot: root,
    runId: RUN_ID,
  }), created);

  const reused = await createOrReadFrozenCandidateSnapshot(creationInput(root, {
    createdAt: "2026-08-28T03:00:00.000Z",
  }));
  assert.equal(reused.createdAt, CREATED_AT);
  assert.deepEqual(await fs.readFile(target), bytesBefore);

  await assert.rejects(
    createOrReadFrozenCandidateSnapshot(creationInput(root, {
      batchFingerprint: SHA_D,
      createdAt: "2026-08-28T04:00:00.000Z",
    })),
    { code: "FROZEN_CANDIDATE_SNAPSHOT_MISMATCH" },
  );
  assert.deepEqual(await fs.readFile(target), bytesBefore);
});

test("concurrent same-identity creators converge on one snapshot without overwrite", async (t) => {
  const root = await temporaryRoot(t);
  const created = await Promise.all(Array.from({ length: 8 }, (_, index) => (
    createOrReadFrozenCandidateSnapshot(creationInput(root, {
      createdAt: `2026-08-28T02:${String(10 + index).padStart(2, "0")}:00.000Z`,
    }))
  )));
  assert.equal(new Set(created.map((entry) => entry.createdAt)).size, 1);
  assert.equal(new Set(created.map((entry) => entry.candidateFingerprint)).size, 1);
  const read = await readFrozenCandidateSnapshot({
    builtinGenerationRoot: root,
    runId: RUN_ID,
  });
  assert.equal(read.createdAt, created[0].createdAt);
});

test("an existing invalid file is rejected and never overwritten", async (t) => {
  const root = await temporaryRoot(t);
  const target = frozenCandidateSnapshotPath(root, RUN_ID);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const sentinel = Buffer.from("untrusted-existing-bytes\n", "utf8");
  await fs.writeFile(target, sentinel, { flag: "wx" });
  await assert.rejects(
    createOrReadFrozenCandidateSnapshot(creationInput(root)),
    { code: "INVALID_FROZEN_CANDIDATE_SNAPSHOT" },
  );
  assert.deepEqual(await fs.readFile(target), sentinel);
});

test("concurrent creation settles a hard-link retirement without relaxing strict reads", async (t) => {
  const root = await temporaryRoot(t);
  const input = creationInput(root);
  const expected = await createOrReadFrozenCandidateSnapshot(input);
  const target = frozenCandidateSnapshotPath(root, RUN_ID);
  const temporary = `${target}.publishing`;
  await fs.link(target, temporary);
  const open = fs.open.bind(fs);
  let retire = true;
  t.mock.method(fs, "open", async (...args) => {
    const handle = await open(...args);
    if (args[0] === target) {
      const read = handle.readFile.bind(handle);
      handle.readFile = async (...readArgs) => {
        if (retire) { retire = false; await fs.unlink(temporary); }
        return read(...readArgs);
      };
    }
    return handle;
  });
  assert.deepEqual(await createOrReadFrozenCandidateSnapshot(input), expected);
  assert.equal(retire, false);
  assert.deepEqual(await readFrozenCandidateSnapshot({ builtinGenerationRoot: root, runId: RUN_ID }), expected);
});

test("creation fails closed when snapshot metadata never settles", async (t) => {
  const root = await temporaryRoot(t);
  const input = creationInput(root);
  await createOrReadFrozenCandidateSnapshot(input);
  const target = frozenCandidateSnapshotPath(root, RUN_ID);
  const lstat = fs.lstat.bind(fs);
  let reads = 0;
  t.mock.method(fs, "lstat", async (...args) => {
    const stat = await lstat(...args);
    if (args[0] === target) { stat.ctimeNs += 1n; reads++; }
    return stat;
  });
  await assert.rejects(createOrReadFrozenCandidateSnapshot(input), { code: "FROZEN_CANDIDATE_SNAPSHOT_CHANGED" });
  assert.equal(reads, 3);
});

test("strict read rejects non-canonical JSON and a symlink target", async (t) => {
  const root = await temporaryRoot(t);
  const target = frozenCandidateSnapshotPath(root, RUN_ID);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, JSON.stringify(snapshotValue()), { flag: "wx" });
  await assert.rejects(
    readFrozenCandidateSnapshot({ builtinGenerationRoot: root, runId: RUN_ID }),
    { code: "INVALID_FROZEN_CANDIDATE_SNAPSHOT" },
  );

  await fs.rm(target);
  const source = path.join(root, "source.json");
  await fs.writeFile(source, `${JSON.stringify(snapshotValue(), null, 2)}\n`);
  try {
    await fs.symlink(source, target, "file");
  } catch (error) {
    if (["EPERM", "EACCES", "ENOSYS"].includes(error?.code)) {
      t.skip(`当前环境不允许创建文件 symlink：${error.code}`);
      return;
    }
    throw error;
  }
  await assert.rejects(
    readFrozenCandidateSnapshot({ builtinGenerationRoot: root, runId: RUN_ID }),
    { code: "FROZEN_CANDIDATE_SNAPSHOT_NOT_REGULAR" },
  );
});

test("current-item revalidation freezes key/order/double fingerprints but ignores progress", () => {
  const snapshot = validateFrozenCandidateSnapshot(snapshotValue());
  const currentItems = candidates().map((candidate, index) => ({
    key: candidate.key,
    assetFingerprint: candidate.assetFingerprint,
    assetInputFingerprint: candidate.assetInputFingerprint,
    status: index === 0 ? "completed" : "failed",
    hasValidCurrentImage: !candidate.hasValidCurrentImage,
    integrityState: candidate.integrityState === "clear" ? "integrity_blocked" : "clear",
    arbitraryQueueField: true,
  }));
  assert.equal(assertFrozenCandidateItemsCurrent(snapshot, currentItems), true);
  assert.throws(
    () => assertFrozenCandidateItemsCurrent(snapshot, [...currentItems].reverse()),
    { code: "FROZEN_CANDIDATE_ITEMS_CHANGED" },
  );
  assert.throws(
    () => assertFrozenCandidateItemsCurrent(snapshot, [
      { ...currentItems[0], assetInputFingerprint: SHA_A },
      currentItems[1],
    ]),
    { code: "FROZEN_CANDIDATE_ITEMS_CHANGED" },
  );
  assert.throws(
    () => assertFrozenCandidateItemsCurrent(snapshot, currentItems.slice(0, 1)),
    { code: "FROZEN_CANDIDATE_ITEMS_CHANGED" },
  );
});
