import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createHash } from 'node:crypto';

import { createQuarantinedResult } from '../src/server/builtin-generation/quarantined-result-contract.mjs';
import {
  createDiscardedDiagnosticRetentionPort
} from '../src/server/imagegen-recovery/discarded-diagnostic-retention.mjs';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('discarded diagnostic retention durably registers one exact PNG for seven days', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'imagegen-discard-retention-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagingPath = path.join(root, 'managed', 'project-a', 'generation', 'execution-a', 'claim-a');
  const sourcePath = path.join(root, 'quarantined.png');
  const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
  await Promise.all([
    mkdir(stagingPath, { recursive: true }),
    writeFile(sourcePath, png)
  ]);
  const diagnosticRoot = path.join(stagingPath, 'discarded-diagnostic');
  await mkdir(diagnosticRoot, { recursive: true });
  const partialCandidate = path.join(diagnosticRoot, '.quarantined-result.publish.tmp');
  await writeFile(partialCandidate, png.subarray(0, 3));
  const result = createQuarantinedResult({
    claimId: 'claim-a',
    executionId: 'execution-a',
    lane: 'generation',
    assetKey: 'asset-a',
    reasonCode: 'PNG_SHA256_MISMATCH',
    message: 'retain exact diagnostic',
    generatedImagePath: sourcePath,
    pngSha256: sha256(png),
    threadId: 'thread-a',
    turnId: 'turn-a',
    itemId: 'item-a',
    createdAt: '2026-08-30T00:00:00.000Z'
  });
  const retiredClaim = {
    fence: {
      projectId: 'project-a',
      lane: 'generation',
      executionId: 'execution-a',
      slot: 1,
      claimId: 'claim-a',
      nonce: 'nonce-a',
      fenceEpoch: 0,
      runtimeGeneration: 'b'.repeat(32)
    },
    state: { stableState: 'image_recorded', overlay: 'retired' },
    integrityDispositions: [{
      action: 'discard_quarantined_result',
      requeue: true,
      resolvedAt: '2026-08-30T00:00:01.000Z'
    }]
  };
  const syncedDirectories = [];
  const syncedFiles = [];
  const port = createDiscardedDiagnosticRetentionPort({
    managedCodexWorkspace: {
      prepareClaimStaging: async () => ({ stagingPath })
    },
    syncDirectory: async (directory) => { syncedDirectories.push(directory); },
    syncFile: async (target) => { syncedFiles.push(target); }
  });
  const input = {
    quarantinedResult: result,
    retiredClaim,
    retainForMilliseconds: 7 * 24 * 60 * 60 * 1_000,
    projectIntegrityBlocked: false
  };
  assert.equal(await port.retainDiscarded(input), true);
  assert.equal(await port.retainDiscarded(input), true);
  await assert.rejects(readFile(partialCandidate), /ENOENT/u);
  assert.equal(syncedDirectories.includes(diagnosticRoot), true);
  const diagnosticImagePath = path.join(diagnosticRoot, 'quarantined-result.png');
  assert.equal(syncedFiles.includes(partialCandidate), true);
  assert.deepEqual(
    syncedFiles.filter((target) => target === diagnosticImagePath),
    [diagnosticImagePath, diagnosticImagePath]
  );
  assert.deepEqual(
    await readFile(diagnosticImagePath),
    png
  );
  const marker = JSON.parse(await readFile(
    path.join(diagnosticRoot, 'retention.v1.json'),
    'utf8'
  ));
  assert.equal(marker.claimId, 'claim-a');
  assert.equal(marker.discardedAt, '2026-08-30T00:00:01.000Z');
  assert.equal(marker.deleteAfter, '2026-09-06T00:00:01.000Z');
  assert.equal(marker.pngSha256, sha256(png));
  assert.equal(marker.diagnosticImagePath,
    diagnosticImagePath);

  await t.test('a diagnostic-root junction is never followed or accepted', async (child) => {
    const outside = path.join(root, 'outside-diagnostic-root');
    await rm(diagnosticRoot, { recursive: true });
    await mkdir(outside);
    try {
      await symlink(outside, diagnosticRoot, 'junction');
    } catch (error) {
      if (error?.code === 'EPERM') {
        child.skip('Windows policy does not permit creating a directory junction');
        return;
      }
      throw error;
    }
    await assert.rejects(
      port.retainDiscarded(input),
      (error) => error?.code !== 'ENOENT'
    );
    assert.deepEqual(await readFile(sourcePath), png);
  });
});
