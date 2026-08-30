import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

import {
  createImagegenProductionProjectIntegrityGate
} from '../src/server/imagegen-production-project-integrity-gate.mjs';
import { writeJsonFileAtomic } from '../src/server/storage/atomic-json-file.mjs';

const fullFence = (overrides = {}) => ({
  accountIdentityHash: 'a'.repeat(64),
  projectRootIdentity: 'project-root-a',
  projectId: 'project-a',
  lane: 'generation',
  executionId: `execution-${'1'.repeat(32)}`,
  slot: 1,
  claimId: '11111111-1111-4111-8111-111111111111',
  nonce: '22222222-2222-4222-8222-222222222222',
  fenceEpoch: 0,
  runtimeGeneration: '3'.repeat(32),
  ...overrides
});

const quarantine = Object.freeze({
  version: 1,
  claimId: '11111111-1111-4111-8111-111111111111',
  executionId: `execution-${'1'.repeat(32)}`,
  lane: 'generation',
  assetKey: 'asset-a',
  reasonCode: 'FORMAL_OUTPUT_HASH_CONFLICT',
  message: 'formal output hash conflict',
  generatedImagePath: null,
  pngSha256: null,
  threadId: null,
  turnId: null,
  itemId: null,
  createdAt: '2026-08-29T00:00:00.000Z',
  availableActions: ['recheck_quarantined_result', 'discard_quarantined_result']
});

const deferred = () => {
  let resolve;
  const promise = new Promise((settle) => { resolve = settle; });
  return { promise, resolve };
};

test('project integrity gate persists before closing admission and survives restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'imagegen-project-gate-'));
  const storeFile = join(root, 'gate.json');
  const calls = [];
  const gate = createImagegenProductionProjectIntegrityGate({
    storeFile,
    now: () => new Date('2026-08-29T00:00:01.000Z'),
    closeProjectAdmission: async ({ projectId }) => {
      const persisted = JSON.parse(await readFile(storeFile, 'utf8'));
      assert.ok(persisted.projects[projectId]);
      calls.push(`close:${projectId}`);
    }
  });
  assert.equal(await gate.blockProject({
    fullFence: fullFence(),
    reasonCode: quarantine.reasonCode,
    quarantinedResult: quarantine
  }), true);
  assert.deepEqual(calls, ['close:project-a']);
  const restarted = createImagegenProductionProjectIntegrityGate({ storeFile });
  assert.equal(await restarted.readProjectGate({ projectId: 'project-a' }), true);
});

test('decision gate fail-stops locally when blocker persistence fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'imagegen-project-gate-write-failure-'));
  const storeFile = join(root, 'gate.json');
  let afterBlockCalls = 0;
  const gate = createImagegenProductionProjectIntegrityGate({
    storeFile,
    writeJsonFileAtomicImpl: async () => {
      const error = new Error('disk full');
      error.code = 'ENOSPC';
      throw error;
    }
  });
  const publicationError = Object.assign(new Error('formal conflict'), {
    code: 'FORMAL_OUTPUT_HASH_CONFLICT',
    reasonCode: 'FORMAL_OUTPUT_HASH_CONFLICT'
  });
  await assert.rejects(gate.withProjectIntegrityDecision({
    projectId: 'project-a',
    decideBlock: async () => ({
      fullFence: fullFence(),
      reasonCode: quarantine.reasonCode,
      quarantinedResult: quarantine
    }),
    afterBlock: async () => { afterBlockCalls += 1; }
  }, async () => { throw publicationError; }), {
    code: 'PROJECT_INTEGRITY_GATE_PERSISTENCE_FAILED'
  });
  assert.equal(afterBlockCalls, 0);
  assert.equal(await gate.readDurableProjectGate({ projectId: 'project-a' }), false);
  assert.equal(await gate.readProjectGate({ projectId: 'project-a' }), true);
  await assert.rejects(
    gate.withProjectIntegrityClear({ projectId: 'project-a' }, async () => true),
    { code: 'PROJECT_INTEGRITY_GATE_ACTIVE' }
  );
});

test('a durable blocker still settles its permit when admission closure fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'imagegen-project-gate-close-failure-'));
  const storeFile = join(root, 'gate.json');
  let afterBlockCalls = 0;
  const gate = createImagegenProductionProjectIntegrityGate({
    storeFile,
    closeProjectAdmission: async () => {
      const error = new Error('scheduler store unavailable');
      error.code = 'EIO';
      throw error;
    }
  });
  const publicationError = Object.assign(new Error('formal conflict'), {
    code: 'FORMAL_OUTPUT_HASH_CONFLICT',
    reasonCode: 'FORMAL_OUTPUT_HASH_CONFLICT'
  });
  await assert.rejects(gate.withProjectIntegrityDecision({
    projectId: 'project-a',
    decideBlock: async () => ({
      fullFence: fullFence(),
      reasonCode: quarantine.reasonCode,
      quarantinedResult: quarantine
    }),
    afterBlock: async ({ publicationError: observed }) => {
      afterBlockCalls += 1;
      assert.equal(observed, publicationError);
    }
  }, async () => { throw publicationError; }), (error) => {
    assert.equal(error.code, 'PROJECT_INTEGRITY_ADMISSION_CLOSE_FAILED');
    assert.equal(error.projectIntegrityBlockPersisted, true);
    assert.equal(error.publicationError, publicationError);
    return true;
  });
  assert.equal(afterBlockCalls, 1);
  assert.equal(await gate.readDurableProjectGate({ projectId: 'project-a' }), true);
  assert.equal(await gate.readProjectGate({ projectId: 'project-a' }), true);
});

test('project integrity gate rejects conflicting block and mismatched clear', async () => {
  const root = await mkdtemp(join(tmpdir(), 'imagegen-project-gate-'));
  const gate = createImagegenProductionProjectIntegrityGate({
    storeFile: join(root, 'gate.json')
  });
  await gate.blockProject({
    fullFence: fullFence(),
    reasonCode: quarantine.reasonCode,
    quarantinedResult: quarantine
  });
  await assert.rejects(gate.blockProject({
    fullFence: fullFence({ fenceEpoch: 1 }),
    reasonCode: quarantine.reasonCode,
    quarantinedResult: quarantine
  }), { code: 'PROJECT_INTEGRITY_GATE_CONFLICT' });
  await assert.rejects(gate.clearAfterVerifiedRecheck({
    projectId: 'project-a',
    fullFence: fullFence({ fenceEpoch: 1 }),
    quarantinedResult: quarantine
  }), { code: 'PROJECT_INTEGRITY_GATE_CLEAR_MISMATCH' });
  assert.equal(await gate.readProjectGate({ projectId: 'project-a' }), true);
});

test('only the exact verified blocker can clear and reopen project admission', async () => {
  const root = await mkdtemp(join(tmpdir(), 'imagegen-project-gate-'));
  const reopened = [];
  const storeFile = join(root, 'gate.json');
  const gate = createImagegenProductionProjectIntegrityGate({
    storeFile,
    openProjectAdmission: async ({ projectId }) => {
      const persisted = JSON.parse(await readFile(storeFile, 'utf8'));
      assert.ok(persisted.projects[projectId]);
      reopened.push(`prepared:${projectId}`);
    },
    activateProjectAdmission: async ({ projectId }) => {
      const persisted = JSON.parse(await readFile(storeFile, 'utf8'));
      assert.equal(persisted.projects[projectId], undefined);
      reopened.push(`activated:${projectId}`);
    }
  });
  await gate.blockProject({
    fullFence: fullFence(),
    reasonCode: quarantine.reasonCode,
    quarantinedResult: quarantine
  });
  assert.equal(await gate.clearAfterVerifiedRecheck({
    projectId: 'project-a',
    fullFence: fullFence(),
    quarantinedResult: quarantine
  }), true);
  assert.equal(await gate.readProjectGate({ projectId: 'project-a' }), false);
  assert.deepEqual(reopened, ['prepared:project-a', 'activated:project-a']);
});

test('a failed scheduler reopen leaves the durable gate retryable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'imagegen-project-gate-'));
  let attempts = 0;
  const gate = createImagegenProductionProjectIntegrityGate({
    storeFile: join(root, 'gate.json'),
    openProjectAdmission: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('transient scheduler reopen failure');
    }
  });
  await gate.blockProject({
    fullFence: fullFence(),
    reasonCode: quarantine.reasonCode,
    quarantinedResult: quarantine
  });
  await assert.rejects(gate.clearAfterVerifiedRecheck({
    projectId: 'project-a',
    fullFence: fullFence(),
    quarantinedResult: quarantine
  }), /transient scheduler reopen failure/u);
  assert.equal(await gate.readProjectGate({ projectId: 'project-a' }), true);
  assert.equal(await gate.clearAfterVerifiedRecheck({
    projectId: 'project-a',
    fullFence: fullFence(),
    quarantinedResult: quarantine
  }), true);
  assert.equal(attempts, 2);
  assert.equal(await gate.readProjectGate({ projectId: 'project-a' }), false);
});

test('a failed post-delete activation remains exactly retryable in the current process', async () => {
  const root = await mkdtemp(join(tmpdir(), 'imagegen-project-gate-activation-'));
  let activations = 0;
  const gate = createImagegenProductionProjectIntegrityGate({
    storeFile: join(root, 'gate.json'),
    openProjectAdmission: async () => true,
    activateProjectAdmission: async () => {
      activations += 1;
      if (activations === 1) throw new Error('transient local activation failure');
    }
  });
  await gate.blockProject({
    fullFence: fullFence(),
    reasonCode: quarantine.reasonCode,
    quarantinedResult: quarantine
  });
  await assert.rejects(gate.clearAfterVerifiedRecheck({
    projectId: 'project-a',
    fullFence: fullFence(),
    quarantinedResult: quarantine
  }), /transient local activation failure/u);
  assert.equal(await gate.readProjectGate({ projectId: 'project-a' }), true);
  assert.equal(await gate.clearAfterVerifiedRecheck({
    projectId: 'project-a',
    fullFence: fullFence(),
    quarantinedResult: quarantine
  }), true);
  assert.equal(activations, 2);
});

test('a local fail-stop and durable project block win before a later irreversible commit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'imagegen-project-gate-block-first-'));
  const storeFile = join(root, 'gate.json');
  const closeEntered = deferred();
  const releaseClose = deferred();
  const blockerGate = createImagegenProductionProjectIntegrityGate({
    storeFile,
    closeProjectAdmission: async () => {
      closeEntered.resolve();
      await releaseClose.promise;
    }
  });
  const commitGate = createImagegenProductionProjectIntegrityGate({ storeFile });
  const blocking = blockerGate.blockProject({
    fullFence: fullFence(),
    reasonCode: quarantine.reasonCode,
    quarantinedResult: quarantine
  });
  await closeEntered.promise;
  let committed = false;
  const committing = commitGate.withProjectIntegrityClear({ projectId: 'project-a' }, async () => {
      committed = true;
    });
  await assert.rejects(committing, { code: 'PROJECT_INTEGRITY_GATE_ACTIVE' });
  assert.equal(committed, false);
  releaseClose.resolve();
  assert.equal(await blocking, true);
  assert.equal(committed, false);
});

test('an irreversible commit that entered first is serialized before a later project block', async () => {
  const root = await mkdtemp(join(tmpdir(), 'imagegen-project-gate-commit-first-'));
  const storeFile = join(root, 'gate.json');
  const commitEntered = deferred();
  const releaseCommit = deferred();
  const commitGate = createImagegenProductionProjectIntegrityGate({ storeFile });
  const blockerGate = createImagegenProductionProjectIntegrityGate({ storeFile });
  const committing = commitGate.withProjectIntegrityClear({ projectId: 'project-a' }, async () => {
    commitEntered.resolve();
    await releaseCommit.promise;
    return 'committed';
  });
  await commitEntered.promise;
  let blockSettled = false;
  const blocking = blockerGate.blockProject({
    fullFence: fullFence(),
    reasonCode: quarantine.reasonCode,
    quarantinedResult: quarantine
  }).finally(() => { blockSettled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(blockSettled, false);
  releaseCommit.resolve();
  assert.equal(await committing, 'committed');
  assert.equal(await blocking, true);
  assert.equal(await commitGate.readProjectGate({ projectId: 'project-a' }), true);
});

test('verified gate clearing keeps final admission activation atomic against a later block', async () => {
  const root = await mkdtemp(join(tmpdir(), 'imagegen-project-gate-clear-activation-'));
  const storeFile = join(root, 'gate.json');
  const activationEntered = deferred();
  const releaseActivation = deferred();
  const clearingGate = createImagegenProductionProjectIntegrityGate({
    storeFile,
    activateProjectAdmission: async () => {
      activationEntered.resolve();
      await releaseActivation.promise;
    }
  });
  const blockerGate = createImagegenProductionProjectIntegrityGate({ storeFile });
  await clearingGate.blockProject({
    fullFence: fullFence(),
    reasonCode: quarantine.reasonCode,
    quarantinedResult: quarantine
  });
  const clearing = clearingGate.clearAfterVerifiedRecheck({
    projectId: 'project-a',
    fullFence: fullFence(),
    quarantinedResult: quarantine
  });
  await activationEntered.promise;
  let blockSettled = false;
  const blocking = blockerGate.blockProject({
    fullFence: fullFence({ fenceEpoch: 1 }),
    reasonCode: quarantine.reasonCode,
    quarantinedResult: quarantine
  }).finally(() => { blockSettled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(blockSettled, false);
  releaseActivation.resolve();
  assert.equal(await clearing, true);
  assert.equal(await blocking, true);
  assert.equal(
    (await clearingGate.inspectProjectGate({ projectId: 'project-a' })).fullFence.fenceEpoch,
    1
  );
});

test('recheck atomically replaces a newly discovered blocker before a waiting gate enters', async () => {
  const root = await mkdtemp(join(tmpdir(), 'imagegen-project-gate-recheck-upgrade-'));
  const storeFile = join(root, 'gate.json');
  const recheckGate = createImagegenProductionProjectIntegrityGate({ storeFile });
  const waitingGate = createImagegenProductionProjectIntegrityGate({ storeFile });
  await recheckGate.blockProject({
    fullFence: fullFence(),
    reasonCode: quarantine.reasonCode,
    quarantinedResult: quarantine
  });
  const original = await recheckGate.inspectProjectGate({ projectId: 'project-a' });
  const replacement = Object.freeze({
    ...quarantine,
    reasonCode: 'GALLERY_RECEIPT_CONFLICT',
    message: 'immutable receipt changed during exact recheck',
    createdAt: '2026-08-29T00:00:02.000Z'
  });
  const recheckEntered = deferred();
  const releaseRecheck = deferred();
  const publicationError = Object.assign(new Error(replacement.message), {
    code: replacement.reasonCode,
    reasonCode: replacement.reasonCode
  });
  const upgrading = recheckGate.withProjectIntegrityRecheckDecision({
    projectId: 'project-a',
    fullFence: fullFence(),
    quarantinedResult: quarantine,
    decideBlock: async (observed) => {
      assert.equal(observed, publicationError);
      return {
        fullFence: fullFence(),
        reasonCode: replacement.reasonCode,
        quarantinedResult: replacement
      };
    },
    afterBlock: async () => undefined
  }, async () => {
    recheckEntered.resolve();
    await releaseRecheck.promise;
    throw publicationError;
  });
  await recheckEntered.promise;
  let inspectionSettled = false;
  const waitingInspection = waitingGate.inspectProjectGate({ projectId: 'project-a' })
    .finally(() => { inspectionSettled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(inspectionSettled, false);
  releaseRecheck.resolve();
  await assert.rejects(upgrading, (error) => {
    assert.equal(error, publicationError);
    assert.equal(error.projectIntegrityBlockPersisted, true);
    return true;
  });
  const durable = await waitingInspection;
  assert.equal(durable.reasonCode, replacement.reasonCode);
  assert.notEqual(durable.quarantinedResultSha256, original.quarantinedResultSha256);
  let waitingOperationEntered = false;
  await assert.rejects(
    waitingGate.withProjectIntegrityClear({ projectId: 'project-a' }, async () => {
      waitingOperationEntered = true;
    }),
    { code: 'PROJECT_INTEGRITY_GATE_ACTIVE' }
  );
  assert.equal(waitingOperationEntered, false);
});

test('a pending blocker-upgrade outbox prevents clear until restart reconciliation completes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'imagegen-project-gate-upgrade-completion-'));
  const storeFile = join(root, 'gate.json');
  let failCompletion = true;
  const gate = createImagegenProductionProjectIntegrityGate({
    storeFile,
    writeJsonFileAtomicImpl: async (target, value) => {
      if (target.endsWith('.recheck-upgrades.v1.json')
        && Object.keys(value.projects).length === 0 && failCompletion) {
        failCompletion = false;
        const error = new Error('outbox completion unavailable');
        error.code = 'EIO';
        throw error;
      }
      return writeJsonFileAtomic(target, value);
    }
  });
  await gate.blockProject({
    fullFence: fullFence(),
    reasonCode: quarantine.reasonCode,
    quarantinedResult: quarantine
  });
  const replacement = Object.freeze({
    ...quarantine,
    reasonCode: 'GALLERY_RECEIPT_CONFLICT',
    message: 'immutable receipt changed during exact recheck',
    createdAt: '2026-08-29T00:00:02.000Z'
  });
  const publicationError = Object.assign(new Error(replacement.message), {
    code: replacement.reasonCode,
    reasonCode: replacement.reasonCode
  });
  await assert.rejects(gate.withProjectIntegrityRecheckDecision({
    projectId: 'project-a',
    fullFence: fullFence(),
    quarantinedResult: quarantine,
    decideBlock: async () => ({
      fullFence: fullFence(),
      reasonCode: replacement.reasonCode,
      quarantinedResult: replacement
    }),
    afterBlock: async () => undefined
  }, async () => { throw publicationError; }), { code: 'EIO' });
  await assert.rejects(gate.clearAfterVerifiedRecheck({
    projectId: 'project-a',
    fullFence: fullFence(),
    quarantinedResult: replacement
  }), { code: 'PROJECT_INTEGRITY_GATE_UPGRADE_PENDING' });
  let recheckEntered = false;
  await assert.rejects(gate.withProjectIntegrityRecheckDecision({
    projectId: 'project-a',
    fullFence: fullFence(),
    quarantinedResult: replacement,
    decideBlock: async () => null
  }, async () => { recheckEntered = true; }), {
    code: 'PROJECT_INTEGRITY_GATE_UPGRADE_PENDING'
  });
  assert.equal(recheckEntered, false);

  const restarted = createImagegenProductionProjectIntegrityGate({ storeFile });
  assert.equal(await restarted.reconcilePendingRecheckUpgrade({
    projectId: 'project-a'
  }, async ({ replacementBlocker }) => {
    assert.equal(replacementBlocker.reasonCode, replacement.reasonCode);
    return 'reconciled';
  }), 'reconciled');
  assert.equal(await restarted.clearAfterVerifiedRecheck({
    projectId: 'project-a',
    fullFence: fullFence(),
    quarantinedResult: replacement
  }), true);
});
