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
    builtinImagegenSkillPath: path.resolve(
      'skills', '.agents', 'skills', 'ka-builtin-imagegen', 'SKILL.md'
    ),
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

test('gallery revision handoff exposes one bounded batch without prompts or image paths', async () => {
  const handoff = await makeService().createNativeBridgeHandoffText({
    projectId: PROJECT_ID,
    batchId: BATCH_ID
  });

  assert.match(handoff, /模式：dispatch/u);
  assert.match(handoff, /模式：revision-worker/u);
  assert.match(handoff, /get_next_image_revision_job\.mjs/u);
  assert.match(handoff, /--batch-id/u);
  assert.match(handoff, /软件脚本根/u);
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
      builtinImagegenSkillPath: path.resolve(
        'skills', '.agents', 'skills', 'ka-builtin-imagegen', 'SKILL.md'
      ),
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
  assert.match(handoff, /--resume/u);
  assert.match(handoff, /持久化恢复派发/u);
});
