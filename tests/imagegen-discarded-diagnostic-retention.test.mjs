import assert from 'node:assert/strict';
import { lstat, mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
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
  const externalLegacyCandidate = path.join(diagnosticRoot, '.quarantined-result.publish.tmp');
  await writeFile(externalLegacyCandidate, png);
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
  let candidateCrashInjected = false;
  const crashPort = createDiscardedDiagnosticRetentionPort({
    managedCodexWorkspace: {
      prepareClaimStaging: async () => ({ stagingPath })
    },
    syncDirectory: async (directory) => { syncedDirectories.push(directory); },
    syncFile: async (target) => { syncedFiles.push(target); },
    maybeFault: async (stage) => {
      if (stage !== 'after_owned_candidate_identity_marker' || candidateCrashInjected) return;
      candidateCrashInjected = true;
      throw Object.assign(new Error('simulated diagnostic candidate crash'), {
        simulateProcessCrash: true
      });
    }
  });
  await assert.rejects(crashPort.retainDiscarded(input),
    (error) => error?.simulateProcessCrash === true);
  assert.equal(candidateCrashInjected, true);
  assert.equal(await port.retainDiscarded(input), true);
  assert.equal(await port.retainDiscarded(input), true);
  assert.deepEqual(await readFile(externalLegacyCandidate), png);
  assert.equal(syncedDirectories.includes(diagnosticRoot), true);
  const diagnosticImagePath = path.join(diagnosticRoot, 'quarantined-result.png');
  assert.equal(syncedFiles.includes(externalLegacyCandidate), false);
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

test('discarded diagnostic prepare never owner-marks a same-bytes replacement before identity read', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'imagegen-discard-copy-identity-race-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagingPath = path.join(root, 'managed', 'project-copy', 'generation', 'execution-copy', 'claim-copy');
  const sourcePath = path.join(root, 'quarantined.png');
  const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
  await Promise.all([
    mkdir(stagingPath, { recursive: true }),
    writeFile(sourcePath, png)
  ]);
  const quarantinedResult = createQuarantinedResult({
    claimId: 'claim-copy',
    executionId: 'execution-copy',
    lane: 'generation',
    assetKey: 'asset-copy',
    reasonCode: 'PNG_SHA256_MISMATCH',
    message: 'bind diagnostic candidate to its creator',
    generatedImagePath: sourcePath,
    pngSha256: sha256(png),
    threadId: 'thread-copy',
    turnId: 'turn-copy',
    itemId: 'item-copy',
    createdAt: '2026-08-30T00:00:00.000Z'
  });
  const retiredClaim = {
    fence: {
      projectId: 'project-copy',
      lane: 'generation',
      executionId: 'execution-copy',
      slot: 1,
      claimId: 'claim-copy',
      nonce: 'nonce-copy',
      fenceEpoch: 0,
      runtimeGeneration: 'd'.repeat(32)
    },
    state: { stableState: 'image_recorded', overlay: 'retired' },
    integrityDispositions: [{
      action: 'discard_quarantined_result',
      requeue: true,
      resolvedAt: '2026-08-30T00:00:01.000Z'
    }]
  };
  const input = {
    quarantinedResult,
    retiredClaim,
    retainForMilliseconds: 7 * 24 * 60 * 60 * 1_000,
    projectIntegrityBlocked: false
  };
  const dependencies = {
    managedCodexWorkspace: {
      prepareClaimStaging: async () => ({ stagingPath })
    },
    syncDirectory: async () => {},
    syncFile: async () => {}
  };
  let externalPath = null;
  let externalIdentity = null;
  const failingPort = createDiscardedDiagnosticRetentionPort({
    ...dependencies,
    maybeFault: async (stage, payload) => {
      if (stage !== 'after_owned_candidate_copy_before_path_identity') return;
      externalPath = payload.temporaryPath;
      const replacement = `${externalPath}.external`;
      await writeFile(replacement, png);
      externalIdentity = await lstat(replacement, { bigint: true });
      await rm(externalPath);
      await rename(replacement, externalPath);
    }
  });

  await assert.rejects(failingPort.retainDiscarded(input), {
    code: 'DISCARDED_DIAGNOSTIC_CONFLICT'
  });
  const retained = await lstat(externalPath, { bigint: true });
  assert.equal(retained.ino, externalIdentity.ino);
  const recoveredPort = createDiscardedDiagnosticRetentionPort(dependencies);
  assert.equal(await recoveredPort.retainDiscarded(input), true);
  assert.equal(await recoveredPort.retainDiscarded(input), true);
  assert.deepEqual(await readFile(externalPath), png);
  assert.deepEqual(
    await readFile(path.join(stagingPath, 'discarded-diagnostic', 'quarantined-result.png')),
    png
  );
});

test('discarded diagnostic rollback preserves a same-bytes replacement after final identity capture', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'imagegen-discard-rollback-race-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagingPath = path.join(root, 'managed', 'project-b', 'generation', 'execution-b', 'claim-b');
  const sourcePath = path.join(root, 'quarantined.png');
  const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
  await Promise.all([
    mkdir(stagingPath, { recursive: true }),
    writeFile(sourcePath, png)
  ]);
  const result = createQuarantinedResult({
    claimId: 'claim-b',
    executionId: 'execution-b',
    lane: 'generation',
    assetKey: 'asset-b',
    reasonCode: 'PNG_SHA256_MISMATCH',
    message: 'retain exact diagnostic rollback race',
    generatedImagePath: sourcePath,
    pngSha256: sha256(png),
    threadId: 'thread-b',
    turnId: 'turn-b',
    itemId: 'item-b',
    createdAt: '2026-08-30T00:00:00.000Z'
  });
  const retiredClaim = {
    fence: {
      projectId: 'project-b',
      lane: 'generation',
      executionId: 'execution-b',
      slot: 1,
      claimId: 'claim-b',
      nonce: 'nonce-b',
      fenceEpoch: 0,
      runtimeGeneration: 'c'.repeat(32)
    },
    state: { stableState: 'image_recorded', overlay: 'retired' },
    integrityDispositions: [{
      action: 'discard_quarantined_result',
      requeue: true,
      resolvedAt: '2026-08-30T00:00:01.000Z'
    }]
  };
  const diagnosticRoot = path.join(stagingPath, 'discarded-diagnostic');
  const targetPath = path.join(diagnosticRoot, 'quarantined-result.png');
  const replacementPath = `${targetPath}.replacement`;
  let targetSyncs = 0;
  let replacedDuringRetraction = false;
  const port = createDiscardedDiagnosticRetentionPort({
    managedCodexWorkspace: {
      prepareClaimStaging: async () => ({ stagingPath })
    },
    syncDirectory: async () => {},
    syncFile: async (target) => {
      if (target !== targetPath) return;
      targetSyncs += 1;
      if (targetSyncs === 1) throw Object.assign(new Error('target sync failed'), { code: 'EIO' });
    },
    maybeFault: async (stage) => {
      if (stage !== 'after_target_retract_identity_before_exact_unlink') return;
      await writeFile(replacementPath, png);
      await rm(targetPath);
      await rename(replacementPath, targetPath);
      replacedDuringRetraction = true;
    }
  });

  let failure = null;
  await assert.rejects(port.retainDiscarded({
    quarantinedResult: result,
    retiredClaim,
    retainForMilliseconds: 7 * 24 * 60 * 60 * 1_000,
    projectIntegrityBlocked: false
  }), (error) => {
    failure = error;
    return true;
  });
  assert.equal(replacedDuringRetraction, true, [
    failure?.stack,
    ...(failure?.cause?.errors ?? []).map((error) => `${error?.code}: ${error?.stack}`)
  ].join('\n'));
  assert.deepEqual(await readFile(targetPath), png);
});
