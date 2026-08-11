import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createWorkbookValidation } from '../engine/scripts/lib/workbook/validation.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pythonLib = path.join(repoRoot, 'engine', 'scripts', 'lib');

const writeValidationReceiptWithPython = (root) => spawnSync('python', [
  '-c',
  [
    'import sys',
    'from pathlib import Path',
    'sys.path.insert(0, sys.argv[2])',
    'from asset_validation_receipt import validation_snapshot, write_validation_receipt',
    'root = Path(sys.argv[1])',
    'write_validation_receipt(root, validation_snapshot(root))'
  ].join('\n'),
  root,
  pythonLib
], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });

test('Python validation receipts and workbook validation share one complete input protocol', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-validation-receipt-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const cache = path.join(root, 'cache');
  const registry = path.join(cache, '累计记录');
  const screenplay = path.join(root, '剧本');
  const readingProgress = path.join(cache, '阅读进度.json');
  const visualProgress = path.join(cache, '视觉规格回填进度.json');
  const receiptPath = path.join(cache, '.validation_receipt.json');
  await Promise.all([
    mkdir(registry, { recursive: true }),
    mkdir(screenplay, { recursive: true })
  ]);
  await Promise.all([
    writeFile(readingProgress, `${JSON.stringify({ discoveredEpisodes: [] })}\n`, 'utf8'),
    writeFile(visualProgress, `${JSON.stringify({ version: 1, status: 'complete' })}\n`, 'utf8')
  ]);

  const python = writeValidationReceiptWithPython(root);
  assert.equal(python.status, 0, python.stderr);

  const validation = createWorkbookValidation({
    skillRoot: root,
    workbookScopeReceiptPath: path.join(cache, '资产表范围.json'),
    readingProgressPath: readingProgress,
    registryDir: registry,
    screenplayDir: screenplay,
    overviewPath: path.join(cache, '世界观总览.json'),
    validationReceiptPath: receiptPath,
    pendingPath: path.join(cache, '待确认记录.json')
  });
  assert.match(await validation.assertValidationReceipt(), /^[a-f0-9]{64}$/u);

  await writeFile(visualProgress, `${JSON.stringify({ version: 1, status: 'changed' })}\n`, 'utf8');
  await assert.rejects(
    validation.assertValidationReceipt(),
    /资产校验收据已过期/u
  );
});

test('validation receipt protocol resolves layout v2 from the screenplay owner manifest', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-validation-receipt-v2-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const cache = path.join(root, 'cache', 'screenplay');
  const registry = path.join(cache, '累计记录');
  const screenplay = path.join(root, '剧本');
  const readingProgress = path.join(cache, '阅读进度.json');
  const visualProgress = path.join(cache, '视觉规格回填进度.json');
  const receiptPath = path.join(cache, '.validation_receipt.json');
  await Promise.all([
    mkdir(registry, { recursive: true }),
    mkdir(screenplay, { recursive: true })
  ]);
  await Promise.all([
    writeFile(path.join(cache, 'screenplay-manifest.json'), `${JSON.stringify({
      protocolVersion: 1,
      owner: 'screenplay-pipeline',
      layoutVersion: 2,
      sourceManifest: [{ name: 'source.txt', size: 1, sha256: 'a'.repeat(64) }],
      createdAt: '2026-08-11T00:00:00.000Z',
      updatedAt: '2026-08-11T00:00:00.000Z'
    })}\n`, 'utf8'),
    writeFile(readingProgress, `${JSON.stringify({ discoveredEpisodes: [] })}\n`, 'utf8'),
    writeFile(visualProgress, `${JSON.stringify({ version: 1, status: 'complete' })}\n`, 'utf8')
  ]);

  const python = writeValidationReceiptWithPython(root);
  assert.equal(python.status, 0, python.stderr);
  const validation = createWorkbookValidation({
    skillRoot: root,
    workbookScopeReceiptPath: path.join(cache, '资产表范围.json'),
    readingProgressPath: readingProgress,
    registryDir: registry,
    screenplayDir: screenplay,
    overviewPath: path.join(cache, '世界观总览.json'),
    validationReceiptPath: receiptPath,
    pendingPath: path.join(cache, '待确认记录.json')
  });
  assert.match(await validation.assertValidationReceipt(), /^[a-f0-9]{64}$/u);
});
