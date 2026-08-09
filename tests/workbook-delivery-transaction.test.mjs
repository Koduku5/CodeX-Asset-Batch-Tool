import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  access,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  commitPreparedWorkbookDelivery,
  prepareWorkbookDelivery,
  recoverWorkbookDelivery,
} from '../engine/scripts/lib/workbook/delivery-transaction.mjs';
import { readStableFileSnapshot } from '../engine/scripts/lib/pipeline_runtime.mjs';
import { createWorkbookScopeReceipt } from '../engine/scripts/lib/workbook/scope-receipt.mjs';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

const makeFixture = async (context, { withPrevious = false } = {}) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-workbook-delivery-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const workbookPath = path.join(root, 'delivery.xlsx');
  const tempWorkbookPath = path.join(root, `delivery.xlsx.${process.pid}.fixture.tmp`);
  const receiptPath = path.join(root, 'scope.json');
  const journalPath = path.join(root, '.workbook-delivery.transaction.json');
  if (withPrevious) await writeFile(workbookPath, 'previous workbook');
  await writeFile(tempWorkbookPath, 'next workbook');
  const expectedPreviousWorkbookSnapshot = await readStableFileSnapshot(workbookPath);
  const nextReceipt = createWorkbookScopeReceipt({
    scope: null,
    sourceFingerprint: 'a'.repeat(64),
    validationFingerprint: 'b'.repeat(64),
    workbookSha256: sha256('next workbook'),
    updatedAt: '2026-08-09T00:00:00.000Z',
  });
  return {
    journalPath,
    nextReceipt,
    receiptPath,
    tempWorkbookPath,
    workbookPath,
    expectedPreviousWorkbookSnapshot,
  };
};

const assertMissing = async (filePath) => assert.rejects(access(filePath), { code: 'ENOENT' });

test('workbook delivery commits the workbook and matching scope receipt as one recoverable unit', async (context) => {
  const fixture = await makeFixture(context, { withPrevious: true });
  const prepared = await prepareWorkbookDelivery(fixture);

  await commitPreparedWorkbookDelivery({ ...fixture, token: prepared.token });

  assert.equal(await readFile(fixture.workbookPath, 'utf8'), 'next workbook');
  assert.deepEqual(JSON.parse(await readFile(fixture.receiptPath, 'utf8')), fixture.nextReceipt);
  await assertMissing(fixture.journalPath);
  await assertMissing(fixture.tempWorkbookPath);
});

test('recovery rolls the receipt forward after a crash between workbook rename and receipt write', async (context) => {
  const fixture = await makeFixture(context);
  await prepareWorkbookDelivery(fixture);
  await rename(fixture.tempWorkbookPath, fixture.workbookPath);

  const result = await recoverWorkbookDelivery(fixture);

  assert.deepEqual(result, { recovered: true, outcome: 'committed' });
  assert.equal(await readFile(fixture.workbookPath, 'utf8'), 'next workbook');
  assert.deepEqual(JSON.parse(await readFile(fixture.receiptPath, 'utf8')), fixture.nextReceipt);
  await assertMissing(fixture.journalPath);
});

test('recovery aborts a prepared transaction that never replaced the previous workbook', async (context) => {
  const fixture = await makeFixture(context, { withPrevious: true });
  await writeFile(fixture.receiptPath, '{"preserved":true}\n');
  await prepareWorkbookDelivery(fixture);

  const result = await recoverWorkbookDelivery(fixture);

  assert.deepEqual(result, { recovered: true, outcome: 'aborted' });
  assert.equal(await readFile(fixture.workbookPath, 'utf8'), 'previous workbook');
  assert.deepEqual(JSON.parse(await readFile(fixture.receiptPath, 'utf8')), { preserved: true });
  await assertMissing(fixture.journalPath);
  await assertMissing(fixture.tempWorkbookPath);
});
