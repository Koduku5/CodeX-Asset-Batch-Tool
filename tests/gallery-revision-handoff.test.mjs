import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import {
  GalleryRevisionHandoffError,
  createGalleryRevisionHandoffService
} from '../src/server/gallery-revision-handoff.mjs';

const PROJECT_ID = 'project-a';
const BATCH_ID = `rev-batch-${'a'.repeat(32)}`;

const makeService = (status = 'ready') => createGalleryRevisionHandoffService({
  resolveNativeWorkerContext: async ({ projectId }) => ({
    projectId,
    projectRoot: path.resolve('fixture', projectId),
    projectName: '雾都档案',
    softwareScriptsRoot: path.resolve('engine', 'scripts')
  }),
  getBatchStatus: async ({ projectId, batchId }) => ({
    projectId,
    batchId,
    status,
    pending: status === 'ready' ? 2 : 0,
    message: ''
  })
});

test('gallery revision handoff exposes three bounded command workers without prompts or image paths', async () => {
  const handoff = await makeService().createNativeBridgeHandoffText({
    projectId: PROJECT_ID,
    batchId: BATCH_ID
  });

  assert.match(handoff, /模式：dispatch/u);
  assert.equal((handoff.match(/模式：gallery-worker/gu) ?? []).length, 3);
  assert.match(handoff, /imagegen_worker\.mjs/u);
  assert.match(handoff, /complete-and-next/u);
  assert.match(handoff, /fail-and-next/u);
  assert.match(handoff, /--batch-id/u);
  assert.match(handoff, /软件脚本根/u);
  assert.match(handoff, /返修｜雾都档案｜准备中｜1\/3/u);
  assert.match(handoff, /返修｜雾都档案｜准备中｜3\/3/u);
  assert.match(handoff, /返修｜雾都档案｜<assetName>｜1\/3/u);
  assert.doesNotMatch(handoff, /｜项目名称｜/u);
  assert.match(handoff, /projectId \+ businessType\(revision\) \+ slot 持久化维护 threadId\/hostId/u);
  assert.match(handoff, /不要用用户可见标题作为复用条件/u);
  assert.doesNotMatch(handoff, /builtin-imagegen/u);
  assert.match(handoff, new RegExp(BATCH_ID, 'u'));
  assert.doesNotMatch(handoff, /PRIVATE_PROMPT|CHAR-0001_PRIVATE\.png/u);
});

test('gallery revision handoff rejects completed and malformed batches', async () => {
  await assert.rejects(
    makeService('complete').createNativeBridgeHandoffText({ projectId: PROJECT_ID, batchId: BATCH_ID }),
    (error) => error instanceof GalleryRevisionHandoffError
      && error.code === 'REVISION_BATCH_NOT_READY'
  );
  await assert.rejects(
    makeService().createNativeBridgeHandoffText({ projectId: PROJECT_ID, batchId: '../escape' }),
    (error) => error instanceof GalleryRevisionHandoffError
      && error.code === 'INVALID_REVISION_BATCH_ID'
  );
});

test('gallery revision handoff claims the persistent dispatch phase before exposing native text', async () => {
  const calls = [];
  const service = createGalleryRevisionHandoffService({
    resolveNativeWorkerContext: async ({ projectId }) => ({
      projectId,
      projectRoot: path.resolve('fixture', projectId),
      projectName: '雾都档案',
      softwareScriptsRoot: path.resolve('engine', 'scripts')
    }),
    beginDispatch: async (input) => {
      calls.push(input);
      return {
        version: 1,
        projectId: input.projectId,
        batchId: input.batchId,
        status: 'active',
        pending: 0,
        active: 1,
        resume: true,
        message: '正在恢复'
      };
    }
  });
  const handoff = await service.createNativeBridgeHandoffText({
    projectId: PROJECT_ID,
    batchId: BATCH_ID
  });
  assert.deepEqual(calls, [{ projectId: PROJECT_ID, batchId: BATCH_ID }]);
  assert.match(handoff, /start 会自动恢复/u);
  assert.match(handoff, /持久化恢复派发/u);
  assert.doesNotMatch(handoff, /builtin-imagegen/u);
});
