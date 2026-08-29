import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

import {
  createImagegenProductionProjectIntegrityGate
} from '../src/server/imagegen-production-project-integrity-gate.mjs';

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
  assert.equal(await gate.readProjectGate({ projectId: 'project-a' }), false);
  assert.equal(await gate.clearAfterVerifiedRecheck({
    projectId: 'project-a',
    fullFence: fullFence(),
    quarantinedResult: quarantine
  }), true);
  assert.equal(activations, 2);
});
