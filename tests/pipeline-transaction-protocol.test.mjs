import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  PipelineTransactionProtocolError,
  recoverPendingTransaction,
  transactionalCommitJson,
  withRecoveredPipelineTransactionSnapshot,
} from "../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs";
import {
  cleanCapturedPipelineMutationGuardForTesting,
  setPipelineTransactionGuardReleaseForTesting,
} from "../engine/scripts/lib/pipeline-runtime/transaction-protocol/guard.mjs";
import { releasePipelineLock } from "../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs";
import {
  PROJECT_STORAGE_LAYOUT_MARKER_OWNER,
  PROJECT_STORAGE_LAYOUT_VERSION,
  screenplayStoragePaths,
} from "../engine/scripts/lib/project-storage-layout.mjs";

const makeCache = async (context) => {
  const cache = await mkdtemp(path.join(os.tmpdir(), "ka-pipeline-transaction-"));
  context.after(() => rm(cache, { recursive: true, force: true }));
  return cache;
};

const exists = (target) => readFile(target).then(() => true, (error) => {
  if (error?.code === "ENOENT") return false;
  throw error;
});

const readJson = async (target) => JSON.parse(await readFile(target, "utf8"));

const writeJson = async (target, value) => {
  await writeFile(target, `${JSON.stringify(value, null, 2)}\n`, "utf8");
};

const deferred = () => {
  let resolve;
  const promise = new Promise((settle) => { resolve = settle; });
  return { promise, resolve };
};

const transactionArtifacts = async (cache) => {
  const items = await readdir(cache);
  return items.filter((item) => item === ".pipeline.transaction.json"
    || item === ".pipeline-transactions");
};

const makeDeadOwner = async (cache) => {
  const journalPath = path.join(cache, ".pipeline.transaction.json");
  const journal = await readJson(journalPath);
  journal.processId = 2_147_483_647;
  journal.processStartTime = "2000-01-01T00:00:00.000Z";
  await writeJson(journalPath, journal);
  return journal;
};

const leaveCommittingTransaction = async (cache, targets) => {
  await assert.rejects(
    transactionalCommitJson(cache, "fault-injection", new Map(targets), {
      onEvent: (event, { index }) => {
        if (event === "target-applied" && index === 0) throw new Error("injected commit failure");
      },
      beforeJournalWrite: (journal) => {
        if (journal.phase === "rolling_back") throw new Error("injected rollback failure");
      },
    }),
    /injected commit failure/u,
  );
  return makeDeadOwner(cache);
};

test("ordered JSON transaction deletes first and writes the queue last", async (context) => {
  const cache = await makeCache(context);
  const preset = path.join(cache, "builtin.json");
  const routing = path.join(cache, "routing.json");
  const queue = path.join(cache, "queue.json");
  await Promise.all([
    writeJson(preset, { version: "before-preset" }),
    writeJson(routing, { version: "before-routing" }),
    writeJson(queue, { version: "before-queue" }),
  ]);
  const applied = [];
  let observedJournal;

  await transactionalCommitJson(
    cache,
    "external_asset_registration",
    new Map([[queue, { version: "after-queue" }]]),
    {
      deletePaths: [preset, routing],
      onEvent: (event, payload) => {
        if (event === "target-applied") applied.push(payload.entry.target);
        if (event === "after-verified") observedJournal = structuredClone(payload.journal);
      },
    },
  );

  assert.deepEqual(applied, ["builtin.json", "routing.json", "queue.json"]);
  assert.equal(await exists(preset), false);
  assert.equal(await exists(routing), false);
  assert.deepEqual(await readJson(queue), { version: "after-queue" });
  assert.equal(observedJournal.protocolVersion, 1);
  assert.match(observedJournal.token, /^[a-f0-9]{32}$/u);
  assert.equal(observedJournal.phase, "committing");
  assert.equal(observedJournal.appliedCount, 3);
  assert.equal(observedJournal.stageDir, `.pipeline-transactions/${observedJournal.token}`);
  assert.deepEqual(
    observedJournal.entries.map(({ target, beforeExists, afterExists }) => ({
      target, beforeExists, afterExists,
    })),
    [
      { target: "builtin.json", beforeExists: true, afterExists: false },
      { target: "routing.json", beforeExists: true, afterExists: false },
      { target: "queue.json", beforeExists: true, afterExists: true },
    ],
  );
  assert.deepEqual(await transactionArtifacts(cache), []);
});

test("an injected pre-commit failure restores every target and removes protocol state", async (context) => {
  const cache = await makeCache(context);
  const first = path.join(cache, "first.json");
  const second = path.join(cache, "second.json");
  await writeJson(first, { value: "before-first" });
  await writeJson(second, { value: "before-second" });

  await assert.rejects(
    transactionalCommitJson(cache, "rollback", new Map([
      [first, { value: "after-first" }],
      [second, { value: "after-second" }],
    ]), {
      onEvent: (event, { index }) => {
        if (event === "target-applied" && index === 0) throw new Error("injected commit failure");
      },
    }),
    /injected commit failure/u,
  );

  assert.deepEqual(await readJson(first), { value: "before-first" });
  assert.deepEqual(await readJson(second), { value: "before-second" });
  assert.deepEqual(await transactionArtifacts(cache), []);
});

test("the same process can retry recovery after pre-commit cleanup also fails", async (context) => {
  const cache = await makeCache(context);
  const target = path.join(cache, "queue.json");
  await writeJson(target, { value: "before" });

  await assert.rejects(
    transactionalCommitJson(cache, "self-recovery", new Map([
      [target, { value: "after" }],
    ]), {
      onEvent: (event) => {
        if (event === "target-applied") throw new Error("injected commit failure");
        if (event === "before-cleanup") throw new Error("injected cleanup failure");
      },
    }),
    (error) => /injected commit failure/u.test(error.message)
      && /injected cleanup failure/u.test(error.rollbackError?.message ?? ""),
  );

  assert.deepEqual(await readJson(target), { value: "before" });
  assert.equal((await readJson(path.join(cache, ".pipeline.transaction.json"))).phase, "rolling_back");
  assert.equal(await recoverPendingTransaction(cache), true);
  assert.deepEqual(await readJson(target), { value: "before" });
  assert.deepEqual(await transactionArtifacts(cache), []);
});

test("a cleanup failure after committed is successful and later recovery is cleanup-only", async (context) => {
  const cache = await makeCache(context);
  const target = path.join(cache, "queue.json");
  await writeJson(target, { value: "before" });
  let cleanupFailures = 0;

  await transactionalCommitJson(cache, "cleanup-retry", new Map([
    [target, { value: "after" }],
  ]), {
    onEvent: (event) => {
      if (event === "before-cleanup" && cleanupFailures++ === 0) {
        throw new Error("injected cleanup failure");
      }
    },
  });

  assert.deepEqual(await readJson(target), { value: "after" });
  const journal = await readJson(path.join(cache, ".pipeline.transaction.json"));
  assert.equal(journal.phase, "committed");
  await unlink(path.join(cache, journal.entries[0].before));
  assert.equal(await recoverPendingTransaction(cache), true);
  assert.deepEqual(await readJson(target), { value: "after" });
  assert.deepEqual(await transactionArtifacts(cache), []);
  assert.equal(await recoverPendingTransaction(cache), false);
});

test("pre-commit recovery still rejects a foreign live owner", async (context) => {
  const cache = await makeCache(context);
  const target = path.join(cache, "queue.json");
  await writeJson(target, { value: "before" });
  await assert.rejects(
    transactionalCommitJson(cache, "live-owner", new Map([
      [target, { value: "after" }],
    ]), {
      onEvent: async (event, { index }) => {
        if (event === "target-applied" && index === 0) {
          await writeJson(target, { value: "third-state" });
          throw new Error("leave live-owner journal");
        }
      },
    }),
    /leave live-owner journal/u,
  );

  const journalPath = path.join(cache, ".pipeline.transaction.json");
  const journal = await readJson(journalPath);
  journal.host = `foreign-${journal.host}`;
  await writeJson(journalPath, journal);

  await assert.rejects(
    recoverPendingTransaction(cache, { classifyOwner: async () => "alive" }),
    (error) => error instanceof PipelineTransactionProtocolError
      && /still owned by a live process/u.test(error.message),
  );
  assert.deepEqual(await readJson(target), { value: "third-state" });
  assert.equal((await transactionArtifacts(cache)).includes(".pipeline.transaction.json"), true);
});

test("dead-owner recovery rolls back mixed states and tolerates partially cleaned stage files", async (context) => {
  const cache = await makeCache(context);
  const first = path.join(cache, "first.json");
  const second = path.join(cache, "second.json");
  await writeJson(first, { value: "before-first" });
  await writeJson(second, { value: "before-second" });
  const journal = await leaveCommittingTransaction(cache, [
    [first, { value: "after-first" }],
    [second, { value: "after-second" }],
  ]);
  for (const entry of journal.entries) {
    if (entry.after) await unlink(path.join(cache, entry.after));
  }

  assert.equal(await recoverPendingTransaction(cache), true);
  assert.deepEqual(await readJson(first), { value: "before-first" });
  assert.deepEqual(await readJson(second), { value: "before-second" });
  assert.deepEqual(await transactionArtifacts(cache), []);
});

test("dead-owner recovery fails closed on third-state target content", async (context) => {
  const cache = await makeCache(context);
  const target = path.join(cache, "queue.json");
  await writeJson(target, { value: "before" });
  await assert.rejects(
    transactionalCommitJson(cache, "third-state", new Map([
      [target, { value: "after" }],
    ]), {
      onEvent: async (event, { index }) => {
        if (event === "target-applied" && index === 0) {
          await writeJson(target, { value: "unknown" });
          throw new Error("leave third state");
        }
      },
    }),
    /leave third state/u,
  );
  await makeDeadOwner(cache);

  await assert.rejects(
    recoverPendingTransaction(cache),
    (error) => error instanceof PipelineTransactionProtocolError
      && /unknown third-state content/u.test(error.message),
  );
  assert.deepEqual(await readJson(target), { value: "unknown" });
  assert.equal((await transactionArtifacts(cache)).includes(".pipeline.transaction.json"), true);
});

test("committed recovery fails closed when its stage contains unknown content", async (context) => {
  const cache = await makeCache(context);
  const target = path.join(cache, "queue.json");
  await writeJson(target, { value: "before" });
  await transactionalCommitJson(cache, "unknown-stage-content", new Map([
    [target, { value: "after" }],
  ]), {
    onEvent: (event) => {
      if (event === "before-cleanup") throw new Error("retain committed state");
    },
  });
  const journal = await readJson(path.join(cache, ".pipeline.transaction.json"));
  await writeFile(path.join(cache, journal.stageDir, "rogue.bin"), "rogue", "utf8");

  await assert.rejects(
    recoverPendingTransaction(cache),
    (error) => error instanceof PipelineTransactionProtocolError
      && /unknown content/u.test(error.message),
  );
  assert.deepEqual(await readJson(target), { value: "after" });
  assert.equal(await exists(path.join(cache, journal.stageDir, "rogue.bin")), true);
});

test("cleanup never removes a journal that was replaced by a later transaction", async (context) => {
  const cache = await makeCache(context);
  const target = path.join(cache, "queue.json");
  await writeJson(target, { value: "before" });
  let replacement;

  await transactionalCommitJson(cache, "cleanup-cas", new Map([
    [target, { value: "after" }],
  ]), {
    onEvent: async (event, { journal }) => {
      if (event !== "before-cleanup") return;
      replacement = { ...journal, token: "b".repeat(32), stageDir: `.pipeline-transactions/${"b".repeat(32)}` };
      await writeJson(path.join(cache, ".pipeline.transaction.json"), replacement);
    },
  });

  assert.deepEqual(await readJson(path.join(cache, ".pipeline.transaction.json")), replacement);
});

test("transaction guard prevents old cleanup from crossing a successor publication", async (context) => {
  const cache = await makeCache(context);
  const target = path.join(cache, "queue.json");
  await writeJson(target, { value: "before" });
  const firstCleanup = deferred();
  const releaseFirst = deferred();
  const secondWaiting = deferred();
  const secondCleanup = deferred();
  const releaseSecond = deferred();

  const first = transactionalCommitJson(cache, "first", new Map([
    [target, { value: "first" }],
  ]), {
    onEvent: async (event) => {
      if (event !== "before-cleanup") return;
      firstCleanup.resolve();
      await releaseFirst.promise;
    },
  });
  await firstCleanup.promise;

  const second = transactionalCommitJson(cache, "second", new Map([
    [target, { value: "second" }],
  ]), {
    onGuardBusy: () => secondWaiting.resolve(),
    onEvent: async (event) => {
      if (event !== "before-cleanup") return;
      secondCleanup.resolve();
      await releaseSecond.promise;
    },
  });
  await secondWaiting.promise;
  assert.equal((await readJson(path.join(cache, ".pipeline.transaction.json"))).kind, "first");

  releaseFirst.resolve();
  await secondCleanup.promise;
  await first;
  assert.equal((await readJson(path.join(cache, ".pipeline.transaction.json"))).kind, "second");

  releaseSecond.resolve();
  await second;
  assert.deepEqual(await readJson(target), { value: "second" });
  assert.deepEqual(await transactionArtifacts(cache), []);
});

test("a recovered read snapshot keeps writers outside until the related files are captured", async (context) => {
  const cache = await makeCache(context);
  const target = path.join(cache, "queue.json");
  await writeJson(target, { value: "before" });
  const entered = deferred();
  const releaseRead = deferred();
  const writerWaiting = deferred();

  const snapshot = withRecoveredPipelineTransactionSnapshot(cache, async () => {
    entered.resolve();
    await releaseRead.promise;
    return readJson(target);
  });
  await entered.promise;
  const writer = transactionalCommitJson(cache, "after-snapshot", new Map([
    [target, { value: "after" }],
  ]), {
    onGuardBusy: () => writerWaiting.resolve(),
  });
  await writerWaiting.promise;
  assert.deepEqual(await readJson(target), { value: "before" });
  releaseRead.resolve();

  assert.deepEqual(await snapshot, { value: "before" });
  await writer;
  assert.deepEqual(await readJson(target), { value: "after" });
});

test("a committed transaction is not reported failed when guard release fails", async (context) => {
  const cache = await makeCache(context);
  const target = path.join(cache, "queue.json");
  const guardPath = path.join(cache, ".pipeline.transaction.lock");
  await writeJson(target, { value: "before" });

  await transactionalCommitJson(cache, "release-failure", new Map([
    [target, { value: "after" }],
  ]), {
    onEvent: async (event) => {
      if (event !== "committed") return;
      const guard = await readJson(guardPath);
      await writeJson(guardPath, { ...guard, token: "replacement-token" });
    },
  });

  assert.deepEqual(await readJson(target), { value: "after" });
  assert.deepEqual(await transactionArtifacts(cache), []);
  assert.equal((await readJson(guardPath)).token, "replacement-token");
});

test("a transient guard release failure is retried and the next transaction can continue", async (context) => {
  const cache = await makeCache(context);
  const target = path.join(cache, "queue.json");
  let releaseAttempts = 0;
  context.after(() => setPipelineTransactionGuardReleaseForTesting());

  await transactionalCommitJson(cache, "first-release-retry", new Map([
    [target, { value: "first" }],
  ]), {
    onEvent: (event) => {
      if (event !== "committed") return;
      const currentGuard = path.join(cache, ".pipeline.transaction.lock");
      setPipelineTransactionGuardReleaseForTesting(async (...args) => {
        releaseAttempts += 1;
        if (releaseAttempts <= 3) {
          if (!await exists(currentGuard)) throw new Error("transaction guard disappeared during release retry");
          throw Object.assign(new Error("injected release failure"), { code: "EBUSY" });
        }
        return releasePipelineLock(...args);
      });
    },
  });
  assert.equal(releaseAttempts, 3);
  assert.equal(await exists(path.join(cache, ".pipeline.transaction.lock")), true);

  await transactionalCommitJson(cache, "second-release-retry", new Map([
    [target, { value: "second" }],
  ]));
  assert.equal(releaseAttempts, 5);
  assert.equal(await exists(path.join(cache, ".pipeline.transaction.lock")), false);
  assert.deepEqual(await readJson(target), { value: "second" });
});

test("a failed lower-level mutation guard release is cleaned by captured token only", async (context) => {
  const cache = await makeCache(context);
  const target = path.join(cache, "queue.json");
  const mutationPath = path.join(cache, ".pipeline.mutation.lock");
  let releaseAttempts = 0;
  setPipelineTransactionGuardReleaseForTesting(async (guardPath, expected) => {
    releaseAttempts += 1;
    const guard = await readJson(guardPath);
    await releasePipelineLock(guardPath, expected);
    if (releaseAttempts === 1) {
      await writeJson(mutationPath, {
        protocolVersion: 2,
        kind: "lock_mutation",
        key: ".pipeline.transaction.lock",
        leaseMode: "transient",
        processId: process.pid,
        processStartTime: guard.processStartTime,
        host: os.hostname(),
        token: "captured-mutation-token",
      });
      throw Object.assign(new Error("injected mutation release failure"), { code: "EBUSY" });
    }
  });
  context.after(() => setPipelineTransactionGuardReleaseForTesting());

  await transactionalCommitJson(cache, "mutation-release-retry", new Map([
    [target, { value: "after" }],
  ]));

  assert.equal(releaseAttempts, 1);
  assert.equal(await exists(mutationPath), false);
  assert.equal(await exists(path.join(cache, ".pipeline.transaction.lock")), false);
});

test("retained cleanup never deletes a replacement lower-level mutation guard", async (context) => {
  const cache = await makeCache(context);
  const mutationPath = path.join(cache, ".pipeline.mutation.lock");
  const capturedMutation = {
    protocolVersion: 2,
    kind: "lock_mutation",
    key: ".pipeline.transaction.lock",
    leaseMode: "transient",
    processId: process.pid,
    processStartTime: new Date().toISOString(),
    host: os.hostname(),
    token: "captured-mutation-token",
  };
  await writeJson(mutationPath, { ...capturedMutation, token: "replacement-mutation-token" });
  await assert.rejects(
    cleanCapturedPipelineMutationGuardForTesting({
      guardPath: path.join(cache, ".pipeline.transaction.lock"),
      lock: capturedMutation,
      mutationToken: capturedMutation.token,
    }),
    /changed before retained cleanup/u,
  );
  assert.deepEqual(
    await readJson(mutationPath),
    { ...capturedMutation, token: "replacement-mutation-token" },
  );
});

test("out-of-cache, protocol-state, and duplicate targets are rejected before publishing", async (context) => {
  const cache = await makeCache(context);
  const outside = path.join(path.dirname(cache), "outside.json");
  const target = path.join(cache, "queue.json");
  const journal = path.join(cache, ".pipeline.transaction.json");

  await assert.rejects(
    transactionalCommitJson(cache, "outside", new Map([[outside, {}]])),
    /escapes Cache/u,
  );
  await assert.rejects(
    transactionalCommitJson(cache, "reserved", new Map([[journal, {}]])),
    /overlaps protocol state/u,
  );
  await assert.rejects(
    transactionalCommitJson(cache, "duplicate", new Map([[target, {}]]), {
      deletePaths: [target],
    }),
    /duplicate target/u,
  );
  assert.deepEqual(await transactionArtifacts(cache), []);
  assert.equal(await exists(outside), false);
});

test("layout v3 reserves exact transaction paths without blocking sibling runtime staging", async (context) => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), "ka-pipeline-transaction-v3-"));
  context.after(() => rm(projectRoot, { recursive: true, force: true }));
  const cacheRoot = path.join(projectRoot, "cache");
  const screenplayRoot = path.join(cacheRoot, "screenplay");
  await mkdir(screenplayRoot, { recursive: true });
  await writeJson(path.join(cacheRoot, ".layout.json"), {
    version: PROJECT_STORAGE_LAYOUT_VERSION,
    owner: PROJECT_STORAGE_LAYOUT_MARKER_OWNER,
  });
  const storage = screenplayStoragePaths(screenplayRoot);
  const target = path.join(
    storage.visualSpecStaging, "generation", "results", "00000000.json"
  );

  await transactionalCommitJson(screenplayRoot, "visual-spec-result", new Map([
    [target, { ok: true }],
  ]));
  assert.deepEqual(await readJson(target), { ok: true });

  for (const reserved of [
    storage.transactionJournal,
    path.join(storage.transactionStages, "payload.json"),
    storage.transactionGuard,
  ]) {
    await assert.rejects(
      transactionalCommitJson(screenplayRoot, "reserved", new Map([[reserved, {}]])),
      /overlaps protocol state|reserved target/u,
    );
  }
});

test("explicit write operations reject non-JSON values before publishing", async (context) => {
  const cache = await makeCache(context);

  await assert.rejects(
    transactionalCommitJson(cache, "invalid-json", {}, {
      operations: [{ action: "write-json", target: "target.json", value: undefined }],
    }),
    /not JSON serializable/u,
  );
  assert.deepEqual(await transactionArtifacts(cache), []);
});

test("expected-before fingerprints reject a stale caller snapshot before publication", async (context) => {
  const cache = await makeCache(context);
  const target = path.join(cache, "queue.json");
  await writeJson(target, { value: "current" });

  await assert.rejects(
    transactionalCommitJson(cache, "stale-caller", new Map(), {
      operations: [{
        action: "write-json",
        target,
        value: { value: "stale-overwrite" },
        expectedBeforeExists: true,
        expectedBeforeSha256: "a".repeat(64),
      }],
    }),
    /changed since the caller snapshot/u,
  );
  assert.deepEqual(await readJson(target), { value: "current" });
  assert.deepEqual(await transactionArtifacts(cache), []);
});

test("a transaction refuses orphaned pre-journal stage content", async (context) => {
  const cache = await makeCache(context);
  const stageRoot = path.join(cache, ".pipeline-transactions");
  await mkdir(stageRoot);
  await writeFile(path.join(stageRoot, "orphan.bin"), "orphan", "utf8");

  await assert.rejects(
    transactionalCommitJson(cache, "orphan-stage", new Map([[path.join(cache, "queue.json"), {}]])),
    /orphaned content/u,
  );
  assert.equal(await readFile(path.join(stageRoot, "orphan.bin"), "utf8"), "orphan");
});

test("journal traversal is rejected without touching the recorded target", async (context) => {
  const cache = await makeCache(context);
  const target = path.join(cache, "queue.json");
  await writeJson(target, { value: "before" });
  await transactionalCommitJson(cache, "traversal", new Map([
    [target, { value: "after" }],
  ]), {
    onEvent: (event) => {
      if (event === "before-cleanup") throw new Error("retain committed state");
    },
  });
  const journalPath = path.join(cache, ".pipeline.transaction.json");
  const journal = await readJson(journalPath);
  journal.entries[0].target = "../outside.json";
  await writeJson(journalPath, journal);

  await assert.rejects(
    recoverPendingTransaction(cache),
    (error) => error instanceof PipelineTransactionProtocolError
      && /escapes Cache/u.test(error.message),
  );
  assert.deepEqual(await readJson(target), { value: "after" });
});
