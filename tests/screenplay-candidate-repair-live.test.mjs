import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readNativeRepairAcceptanceBasis } from '../tools/verify-screenplay-candidate-repair-live.mjs';

test('live repair refuses unfinished extraction and unaccepted scar evidence before any App Server launch', async t => {
  const root = await mkdtemp(join(tmpdir(), 'live-repair-guard-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'manifest.json');
  for (const manifest of [
    { cases: [] },
    { cases: [{ caseId: 'scar_alias', status: 'passed' }, { caseId: 'native_episode', status: 'running' }] },
    { cases: [{ caseId: 'scar_alias', status: 'semantic_failure' }, { caseId: 'native_episode', status: 'passed' }],
      completedAt: '2026-09-10T00:00:00.000Z', authCopyRemoved: true },
    { cases: [{ caseId: 'scar_alias', status: 'passed' }, { caseId: 'native_episode', status: 'passed' }], authCopyRemoved: false }
  ]) {
    await writeFile(path, JSON.stringify(manifest));
    await assert.rejects(readNativeRepairAcceptanceBasis(path), /must pass before live candidate repair/);
  }
});
