import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  acquirePipelineLock,
  acquireProjectExecutionLease,
  createProjectExecutionId,
  releasePipelineLock,
  releaseProjectExecutionLease,
  runWithProjectExecutionContext
} from '../engine/scripts/lib/pipeline_runtime.mjs';

const readSource = (relativePath) => readFile(new URL(`../${relativePath}`, import.meta.url), 'utf8');

test('PowerShell API batch helpers classify locks but never mutate pipeline lock files', async () => {
  const [helper, state, form, launch] = await Promise.all([
    readSource('engine/scripts/lib/pipeline_lock.ps1'),
    readSource('engine/scripts/commands/lib/api-batch-state.ps1'),
    readSource('engine/scripts/commands/lib/api-batch-form.ps1'),
    readSource('engine/scripts/commands/lib/api-batch-launch.ps1')
  ]);
  const combined = [helper, state, form, launch].join('\n');

  assert.doesNotMatch(combined, /Remove-StaleTransientPipelineLock/u);
  assert.doesNotMatch(combined, /Move-Item[^\r\n]*(?:\$lockPath|pipeline\.lock)/iu);
  assert.doesNotMatch(combined, /Remove-Item[^\r\n]*(?:\$lockPath|pipeline\.lock)/iu);
  assert.doesNotMatch(combined, /(?:Delete|Unlink)\([^\r\n]*(?:\$lockPath|pipeline\.lock)/iu);
  assert.doesNotMatch(helper, /New-PipelineLockPayload|Set-Content|Out-File|WriteAllText/iu);

  assert.match(state, /function Test-RecoverableStaleQueueBuildBeforeForm/u);
  assert.match(state, /Get-PipelineLockOwnerState/u);
  assert.match(state, /Only classify here[\s\S]*shared mutation guard/u);
  assert.match(form, /\$recoverableStaleQueueBuild\s*=\s*Test-RecoverableStaleQueueBuildBeforeForm/u);
  assert.match(launch, /\$recoverStaleQueueBuild\s*=\s*\$true/u);
  assert.match(launch, /固定建队器将通过共享锁协议安全恢复/u);
  assert.match(
    launch,
    /& \$nodeRunner -ProjectRoot \$projectRoot \$directoryRedrawQueueBuilder \$projectRoot/u
  );
  assert.match(launch, /& \$nodeRunner @queueArguments/u);
});

test('environment check binds node.ps1 ProjectRoot as a named PowerShell parameter', async () => {
  const source = await readSource('engine/scripts/commands/check_environment.ps1');
  assert.match(source, /\[hashtable\]\$NamedArguments\s*=\s*@\{\}/u);
  assert.match(source, /& \$Executable @NamedArguments @Arguments/u);
  assert.match(
    source,
    /-NamedArguments @\{ ProjectRoot = \$projectRoot \}[\s\S]*-Arguments @\(\$nodeCheckPath, \$projectRoot\)/u
  );
  assert.doesNotMatch(
    source,
    /-Arguments @\('-ProjectRoot', \$projectRoot, \$nodeCheckPath/u
  );
});

test('the Node queue-lock protocol serializes recovery of a dead transient queue builder', async (context) => {
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'ka-powershell-stale-lock-'));
  context.after(() => rm(cacheDir, { recursive: true, force: true }));
  const lockPath = path.join(cacheDir, '.pipeline.lock');
  const now = new Date().toISOString();
  await writeFile(lockPath, `${JSON.stringify({
    protocolVersion: 2,
    kind: 'queue_build',
    key: 'image_queue',
    leaseMode: 'transient',
    processId: 2_147_483_647,
    processStartTime: '2000-01-01T00:00:00.000Z',
    host: os.hostname(),
    token: 'dead-queue-builder-token',
    createdAt: now,
    updatedAt: now
  }, null, 2)}\n`, 'utf8');

  const results = await Promise.allSettled([
    acquirePipelineLock(lockPath, {
      kind: 'queue_build', key: 'replacement-a', leaseMode: 'transient'
    }),
    acquirePipelineLock(lockPath, {
      kind: 'queue_build', key: 'replacement-b', leaseMode: 'transient'
    })
  ]);
  const winners = results.filter((result) => result.status === 'fulfilled');
  const losers = results.filter((result) => result.status === 'rejected');
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  assert.equal(losers[0].reason?.code, 'PIPELINE_LOCKED');
  assert.notEqual(winners[0].value.token, 'dead-queue-builder-token');

  const namesWhileLocked = await readdir(cacheDir);
  assert.equal(namesWhileLocked.includes('.pipeline.mutation.lock'), false);
  assert.equal(namesWhileLocked.some((name) => name.includes('.pipeline.lock.stale.')), false);

  await releasePipelineLock(lockPath, { token: winners[0].value.token });
  assert.equal((await readdir(cacheDir)).includes('.pipeline.mutation.lock'), false);
});

test('stale queue recovery binds the replacement lock to the active outer execution', async (context) => {
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'ka-api-queue-execution-'));
  context.after(() => rm(cacheDir, { recursive: true, force: true }));
  const lockPath = path.join(cacheDir, '.pipeline.lock');
  const now = new Date().toISOString();
  await writeFile(lockPath, `${JSON.stringify({
    protocolVersion: 2,
    kind: 'queue_build',
    key: 'image_queue',
    leaseMode: 'transient',
    processId: 2_147_483_647,
    processStartTime: now,
    host: os.hostname(),
    token: 'dead-outer-queue-builder',
    createdAt: now,
    updatedAt: now
  }, null, 2)}\n`, 'utf8');

  const executionId = createProjectExecutionId();
  const outer = await acquireProjectExecutionLease(cacheDir, {
    executionId,
    owner: 'server-operation',
    state: 'running',
    phase: 'generation',
    label: 'API batch queue build',
    action: 'desktop-api-batch:generate'
  });
  const recovered = await runWithProjectExecutionContext(outer, () => acquirePipelineLock(
    lockPath,
    { kind: 'queue_build', key: 'image_queue', leaseMode: 'transient' }
  ));
  assert.equal(recovered.executionId, executionId);
  assert.notEqual(recovered.token, 'dead-outer-queue-builder');
  await runWithProjectExecutionContext(outer, () => releasePipelineLock(
    lockPath,
    { token: recovered.token }
  ));
  await releaseProjectExecutionLease(cacheDir, {
    executionId,
    owner: 'server-operation',
    token: outer.token
  });
  assert.deepEqual(await readdir(cacheDir), []);
});
