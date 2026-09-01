import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { screenplayStoragePaths } from '../engine/scripts/lib/project-storage-layout.mjs';
import { createExternalAssetRegistrationAdmission } from '../src/server/external-asset-registration-admission.mjs';

test('internal screenplay authority blocks external workbook registration before the first run', async () => {
  const cacheDir = path.join(process.cwd(), '.local', 'admission-screenplay-fixture');
  const storage = screenplayStoragePaths(cacheDir);
  let operationCalled = false;
  const withAdmission = createExternalAssetRegistrationAdmission({
    resolveProjectContext: async () => ({ projectRoot: path.dirname(cacheDir), cacheDir }),
    readProjectJson: async (_root, target) => target === storage.readingProgress
      ? { owner: 'screenplay-pipeline', phase: 'frozen' }
      : null,
    readGalleryActivityKinds: async () => new Set(),
    recoverTransaction: async () => {},
  });

  await assert.rejects(
    withAdmission('project-a', async () => { operationCalled = true; }),
    (error) => error?.code === 'PROJECT_TASK_BUSY'
      && /内部剧本项目不能切换为外部资产表/u.test(error.message),
  );
  assert.equal(operationCalled, false);
});

test('historical ImageGen facts do not block replacement after current work has drained', async (context) => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'external-registration-started-'));
  context.after(() => rm(projectRoot, { recursive: true, force: true }));
  const cacheDir = path.join(projectRoot, 'cache');
  await mkdir(cacheDir, { recursive: true });
  const storage = screenplayStoragePaths(cacheDir);
  let operationCalled = false;
  const withAdmission = createExternalAssetRegistrationAdmission({
    resolveProjectContext: async () => ({ projectRoot, cacheDir }),
    readProjectJson: async (_root, target) => target === storage.imageGenerationStarted
      ? {
          version: 1,
          kind: 'image-generation-started',
          startedAt: '2026-09-01T01:02:03.000Z',
          lane: 'generation',
          backend: 'builtin'
        }
      : target === storage.imageProgress
        ? {
            version: 3,
            items: { '角色:CHAR-001': { status: 'completed', attempts: 1 } }
          }
        : null,
    readGalleryActivityKinds: async () => new Set(),
    recoverTransaction: async () => {}
  });

  await withAdmission('project-a', async () => { operationCalled = true; });
  assert.equal(operationCalled, true);
});
