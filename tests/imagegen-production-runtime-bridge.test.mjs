import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createImagegenProductionRuntimeBridge
} from '../src/server/imagegen-production-runtime-bridge.mjs';

const gate = Object.freeze({
  readProjectGate: async () => false,
  blockProject: async () => true,
  clearAfterVerifiedRecheck: async () => true
});

test('production runtime bridge fails closed before one-time attachment', async () => {
  const bridge = createImagegenProductionRuntimeBridge({ projectIntegrityGate: gate });
  await assert.rejects(bridge.recoveryPort.recoverProject({ projectId: 'project-a' }), {
    code: 'IMAGEGEN_PRODUCTION_RUNTIME_UNAVAILABLE',
    protectedRecovery: true
  });
  assert.throws(() => bridge.assertAttached(), { code: 'IMAGEGEN_PRODUCTION_RUNTIME_UNAVAILABLE' });
});

test('production runtime bridge presents stable supervisor ports across late composition', async () => {
  const bridge = createImagegenProductionRuntimeBridge({ projectIntegrityGate: gate });
  const calls = [];
  const runtime = Object.freeze(Object.fromEntries([
    'recoverProject',
    'recheckQuarantinedResult',
    'discardQuarantinedResult',
    'resolveGenerationControl',
    'reconcileGallerySnapshot',
    'consumeGalleryRecovery'
  ].map((method) => [method, async (input) => {
    calls.push([method, input]);
    return method;
  }])));
  assert.equal(bridge.attach(runtime), true);
  assert.equal(await bridge.recoveryPort.recoverProject({ projectId: 'project-a' }), 'recoverProject');
  assert.equal(await bridge.resolveGenerationControl({ projectId: 'project-a' }), 'resolveGenerationControl');
  assert.equal(await bridge.galleryRecoveryAdapter.consume({ outcome: 'recovered' }), 'consumeGalleryRecovery');
  assert.deepEqual(calls.map(([method]) => method), [
    'recoverProject', 'resolveGenerationControl', 'consumeGalleryRecovery'
  ]);
  assert.throws(() => bridge.attach(runtime), /already attached/u);
});
