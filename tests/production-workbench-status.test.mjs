import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureCurrentProjectLayoutV4 } from '../src/server/project-storage/current-project-layout.mjs';
import { initialProductionContent, writeProductionContent } from '../src/server/production-workbench-storage.mjs';
import { readProductionWorkbenchStatus, writeProductionWorkbenchStatus } from '../src/server/production-workbench-status.mjs';

const data = (projectId) => ({ schemaVersion: 1, projectId, sourceKind: 'draft', revision: 'source-r1',
  assets: [
    { key: 'a', identity: { decision: 'pending' } }, { key: 'b', identity: { decision: 'new' } }
  ], review: { canInitialize: false, canEdit: true, sourceRevision: { revisionId: 'review-r1', draftHash: 'a'.repeat(64) },
    cases: [{ caseId: 'pending' }] }, production: { phase: 'review', revision: 'production-r1', error: null,
    progress: { total: 3, completed: 1, failed: 0 }, world: { state: 'missing' },
    assetsByKey: { a: { state: 'missing' }, b: { state: 'ready' } },
    lock: { state: 'idle', canLock: false, blockedReason: '待审核', error: null, operationId: null, result: null } } });

test('lightweight status persists counts, overlays runtime states and rejects publication without proof', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-production-status-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await ensureCurrentProjectLayoutV4(root);
  const project = { projectId: 'status-project', projectRoot: root };
  const source = data(project.projectId);
  let state = initialProductionContent(source);
  await writeProductionWorkbenchStatus(root, source, state);

  let status = await readProductionWorkbenchStatus(project);
  assert.equal(status.review.unresolvedCount, 1);
  assert.deepEqual(status.production.notes, { total: 2, ready: 1, generating: 0, failed: 0, stale: 0, missing: 1 });
  assert.equal(status.active, false);

  state.job = { status: 'running', ownerPid: process.pid, runId: 'active-run', basisId: 'basis', error: null,
    outcomeUnknown: false, failures: {} };
  state = await writeProductionContent(root, state);
  status = await readProductionWorkbenchStatus(project);
  assert.equal(status.production.phase, 'generating');
  assert.equal(status.active, true);
  assert.equal(status.pollAfterMs, 1500);

  state.job = { ...state.job, ownerPid: 2147483647 };
  state = await writeProductionContent(root, state);
  status = await readProductionWorkbenchStatus(project);
  assert.equal(status.production.phase, 'editing');
  assert.match(status.production.error, /生成服务已中断/u);
  assert.ok(status.production.progress.failed >= 1);

  state.job = { ...state.job, status: 'completed', ownerPid: null, error: null };
  state.lock = { state: 'publishing', ownerPid: process.pid, operationId: 'publish-1', error: null, result: null };
  state = await writeProductionContent(root, state);
  status = await readProductionWorkbenchStatus(project);
  assert.equal(status.production.lock.state, 'publishing');
  assert.equal(status.active, true);

  state.lock = { ...state.lock, state: 'published', ownerPid: null,
    result: { assetCount: 2, formalAssetsSha256: 'formal', workbookSha256: 'workbook' } };
  await writeProductionContent(root, state);
  status = await readProductionWorkbenchStatus(project);
  assert.equal(status.production.lock.state, 'failed');
  assert.match(status.production.lock.error, /发布记录不一致/u);
  assert.equal(status.production.lock.result.assetCount, 2);
  assert.equal(status.active, false);
});
