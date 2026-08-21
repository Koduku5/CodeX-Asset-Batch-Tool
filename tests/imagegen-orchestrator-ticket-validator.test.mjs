import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const validator = path.resolve(
  'skills', '.agents', 'skills', 'ka-imagegen-orchestrator', 'scripts', 'validate-ticket.ps1'
);
const powershell = path.join(
  process.env.SystemRoot ?? 'C:\\Windows',
  'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'
);

const ordinaryTicket = (root) => ({
  version: 2,
  kind: 'ka-imagegen-orchestrator',
  projectId: 'validator-project',
  projectName: '校验项目',
  dispatcherTitle: '校验项目项目调度会话',
  projectRoot: root,
  softwareScriptsRoot: path.join(root, 'scripts'),
  executionId: `execution-${'a'.repeat(32)}`,
  concurrency: 4
});

const validate = (ticketPath) => execFileAsync(
  powershell,
  ['-NoProfile', '-NonInteractive', '-File', validator, '-TicketPath', ticketPath],
  { encoding: 'utf8', windowsHide: true }
);
const powershellLiteral = (value) => `'${value.replaceAll("'", "''")}'`;

test('native orchestrator ticket validator accepts strict ordinary and gallery tickets', {
  skip: process.platform !== 'win32'
}, async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-ticket-validator-'));
  context.after(() => rm(root, { recursive: true, force: true }));

  const ordinaryPath = path.join(root, 'ordinary.json');
  await writeFile(ordinaryPath, JSON.stringify(ordinaryTicket(root)), 'utf8');
  const ordinary = JSON.parse((await validate(ordinaryPath)).stdout);
  assert.equal(ordinary.workKind, 'generation');
  assert.equal(ordinary.concurrency, 4);
  const nested = await execFileAsync(powershell, [
    '-NoProfile', '-NonInteractive', '-Command',
    `cmd /c exit 9; $result = & ${powershellLiteral(validator)} -TicketPath ${powershellLiteral(ordinaryPath)}; if ($LASTEXITCODE -ne 0) { exit 99 }; $result`
  ], { encoding: 'utf8', windowsHide: true });
  assert.equal(JSON.parse(nested.stdout).workKind, 'generation');

  const galleryPath = path.join(root, 'gallery.json');
  await writeFile(galleryPath, JSON.stringify({
    ...ordinaryTicket(root),
    dispatcherTitle: '校验项目返修项目调度会话',
    workKind: 'gallery-revision',
    batchId: `rev-batch-${'a'.repeat(32)}`,
    resume: false
  }), 'utf8');
  const gallery = JSON.parse((await validate(galleryPath)).stdout);
  assert.equal(gallery.workKind, 'gallery-revision');
  assert.equal(gallery.resume, false);
});

test('native orchestrator ticket validator rejects unknown fields and non-integer concurrency', {
  skip: process.platform !== 'win32'
}, async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-ticket-validator-invalid-'));
  context.after(() => rm(root, { recursive: true, force: true }));

  for (const [filename, ticket] of [
    ['unknown.json', { ...ordinaryTicket(root), payload: 'forbidden' }],
    ['fraction.json', { ...ordinaryTicket(root), concurrency: 1.5 }]
  ]) {
    const ticketPath = path.join(root, filename);
    await writeFile(ticketPath, JSON.stringify(ticket), 'utf8');
    await assert.rejects(validate(ticketPath), (error) => {
      assert.equal(error.code, 2);
      assert.match(error.stderr, /INVALID_TICKET/u);
      return true;
    });
  }
});
