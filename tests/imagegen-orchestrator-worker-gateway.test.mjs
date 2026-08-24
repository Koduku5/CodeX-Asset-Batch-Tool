import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const gateway = path.resolve(
  'skills', '.agents', 'skills', 'ka-imagegen-orchestrator', 'scripts', 'invoke-worker.ps1'
);
const powershell = path.join(
  process.env.SystemRoot ?? 'C:\\Windows',
  'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'
);
const executionHex = 'a'.repeat(32);
const claimId = '12345678-1234-1234-1234-123456789abc';

const ordinaryTicket = ({ projectRoot, scriptsRoot, concurrency = 4 }) => ({
  version: 2,
  kind: 'ka-imagegen-orchestrator',
  projectId: 'gateway-project',
  projectName: '网关项目',
  dispatcherTitle: '网关项目项目调度会话',
  projectRoot,
  softwareScriptsRoot: scriptsRoot,
  executionId: `execution-${executionHex}`,
  concurrency
});

const createFixture = async (root) => {
  const canonicalRoot = await realpath(root);
  const projectRoot = path.join(canonicalRoot, 'project');
  const scriptsRoot = path.join(canonicalRoot, 'software-scripts');
  const nodeRunner = path.join(scriptsRoot, 'commands', 'node.ps1');
  const workerScript = path.join(scriptsRoot, 'pipeline', 'imagegen_worker.mjs');
  await Promise.all([
    mkdir(projectRoot, { recursive: true }),
    mkdir(path.dirname(nodeRunner), { recursive: true }),
    mkdir(path.dirname(workerScript), { recursive: true })
  ]);
  await writeFile(nodeRunner, String.raw`[CmdletBinding(PositionalBinding=$false)]
param(
  [string]$ProjectRoot = '',
  [Parameter(ValueFromRemainingArguments=$true)]
  [string[]]$RuntimeArguments = @()
)
[ordered]@{
  projectRoot = $ProjectRoot
  runtimeArguments = @($RuntimeArguments)
} | ConvertTo-Json -Compress
exit 0
`, 'utf8');
  await writeFile(workerScript, '// route capture fixture\n', 'utf8');
  return { projectRoot, scriptsRoot, workerScript };
};

const invoke = (args) => execFileAsync(
  powershell,
  ['-NoProfile', '-NonInteractive', '-File', gateway, ...args],
  { encoding: 'utf8', windowsHide: true }
);

test('ticket-bound worker gateway routes ordinary and gallery tickets without caller pool arguments', {
  skip: process.platform !== 'win32'
}, async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-worker-gateway-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const fixture = await createFixture(root);

  const ordinaryPath = path.join(root, 'ordinary.json');
  await writeFile(
    ordinaryPath,
    JSON.stringify(ordinaryTicket(fixture)),
    'utf8'
  );
  const ordinary = JSON.parse((await invoke([
    '-TicketPath', ordinaryPath,
    '-Slot', '2',
    '-Action', 'start'
  ])).stdout);
  assert.equal(ordinary.projectRoot, fixture.projectRoot);
  assert.deepEqual(ordinary.runtimeArguments, [
    fixture.workerScript,
    fixture.projectRoot,
    'generation',
    'start',
    '--execution-id', `execution-${executionHex}`,
    '--slot', '2'
  ]);
  const ordinaryStatus = JSON.parse((await invoke([
    '-TicketPath', ordinaryPath,
    '-Slot', '1',
    '-Action', 'status'
  ])).stdout);
  assert.deepEqual(ordinaryStatus.runtimeArguments.slice(2), [
    'generation',
    'status',
    '--execution-id', `execution-${executionHex}`,
    '--slot', '1'
  ]);

  const galleryPath = path.join(root, 'gallery.json');
  await writeFile(galleryPath, JSON.stringify({
    ...ordinaryTicket(fixture),
    dispatcherTitle: '网关项目返修项目调度会话',
    workKind: 'gallery-revision',
    batchId: `rev-batch-${executionHex}`,
    resume: false
  }), 'utf8');
  const generatedPath = path.join(path.dirname(fixture.projectRoot), 'generated image.png');
  const gallery = JSON.parse((await invoke([
    '-TicketPath', galleryPath,
    '-Slot', '3',
    '-Action', 'complete-and-next',
    '-ClaimId', claimId,
    '-GeneratedPath', generatedPath
  ])).stdout);
  assert.deepEqual(gallery.runtimeArguments, [
    fixture.workerScript,
    fixture.projectRoot,
    'gallery',
    'complete-and-next',
    '--execution-id', `execution-${executionHex}`,
    '--batch-id', `rev-batch-${executionHex}`,
    '--slot', '3',
    '--concurrency', '4',
    '--claim-id', claimId,
    '--generated-path', generatedPath
  ]);

  const derivationPath = path.join(root, 'derivation.json');
  await writeFile(derivationPath, JSON.stringify({
    ...ordinaryTicket(fixture),
    dispatcherTitle: '网关项目衍生项目调度会话',
    workKind: 'gallery-derivation',
    batchId: `rev-batch-${executionHex}`,
    resume: true
  }), 'utf8');
  const derivation = JSON.parse((await invoke([
    '-TicketPath', derivationPath,
    '-Slot', '4',
    '-Action', 'fail-and-next',
    '-ClaimId', claimId,
    '-ErrorCode', 'UNKNOWN_FAILURE'
  ])).stdout);
  assert.deepEqual(derivation.runtimeArguments.slice(2), [
    'gallery',
    'fail-and-next',
    '--execution-id', `execution-${executionHex}`,
    '--batch-id', `rev-batch-${executionHex}`,
    '--slot', '4',
    '--concurrency', '4',
    '--claim-id', claimId,
    '--error-code', 'UNKNOWN_FAILURE'
  ]);
});

test('ticket-bound worker gateway rejects invalid slots, action parameters and mixed tickets before runtime dispatch', {
  skip: process.platform !== 'win32'
}, async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-worker-gateway-invalid-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const fixture = await createFixture(root);
  const ticketPath = path.join(root, 'ordinary.json');
  await writeFile(ticketPath, JSON.stringify(ordinaryTicket({
    ...fixture,
    concurrency: 2
  })), 'utf8');

  for (const args of [
    ['-TicketPath', ticketPath, '-Slot', '3', '-Action', 'start'],
    ['-TicketPath', ticketPath, '-Slot', '1', '-Action', 'complete-and-next'],
    ['-TicketPath', ticketPath, '-Slot', '1', '-Action', 'start', '-ErrorCode', 'UNKNOWN_FAILURE']
  ]) {
    await assert.rejects(invoke(args), (error) => {
      assert.equal(error.code, 3);
      assert.match(error.stderr, /INVALID_WORKER_ARGUMENTS/u);
      return true;
    });
  }

  const mixedPath = path.join(root, 'mixed.json');
  await writeFile(mixedPath, JSON.stringify({
    ...ordinaryTicket(fixture),
    batchId: `rev-batch-${executionHex}`
  }), 'utf8');
  await assert.rejects(invoke([
    '-TicketPath', mixedPath,
    '-Slot', '1',
    '-Action', 'status'
  ]), (error) => {
    assert.equal(error.code, 2);
    assert.match(error.stderr, /INVALID_TICKET/u);
    return true;
  });
});
