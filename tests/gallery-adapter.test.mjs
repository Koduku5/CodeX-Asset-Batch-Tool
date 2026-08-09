import assert from 'node:assert/strict';
import test from 'node:test';

import {
  GalleryAdapter,
  GalleryAdapterError
} from '../src/ui/services/gallery-adapter.mjs';

const originalImageId = `img-${'a'.repeat(64)}`;
const revisionImageId = `img-${'b'.repeat(64)}`;
const childImageId = `img-${'d'.repeat(64)}`;
const batchId = `rev-batch-${'c'.repeat(32)}`;
const originalVersion = {
  imageId: originalImageId,
  parentImageId: null,
  createdAt: '2026-08-09T12:00:00.000Z',
  backend: 'builtin',
  promptSource: 'exact',
  promptAvailable: true,
  promptPreview: '电影感角色立绘，保持服装统一',
  revisionInstruction: '',
  reviewStatus: 'current',
  width: 1024,
  height: 1536
};
const revisionVersion = {
  imageId: revisionImageId,
  parentImageId: originalImageId,
  createdAt: '2026-08-09T13:00:00.000Z',
  backend: 'builtin',
  promptSource: 'exact',
  promptAvailable: true,
  revisionInstruction: '修复左手，其他部分保持不变',
  reviewStatus: 'pending',
  width: 1024,
  height: 1536
};
const asset = {
  assetId: 'CHAR-001-EP1',
  assetName: '赵媛',
  assetType: 'characters',
  currentImageId: originalImageId,
  pendingReviewCount: 1,
  versions: [originalVersion, revisionVersion]
};
const state = {
  version: 1,
  projectId: 'project-a',
  assets: [asset]
};
const imageDetail = {
  version: 1,
  projectId: 'project-a',
  imageId: originalImageId,
  prompt: '电影感角色立绘，保持服装统一，完整的实际生成提示词。',
  promptSource: 'exact',
  promptAvailable: true
};
const response = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { 'content-type': 'application/json' }
});

test('gallery adapter loads safe summaries and fetches one full prompt only on demand', async () => {
  const calls = [];
  const adapter = new GalleryAdapter({
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return response({ ok: true, data: url.endsWith(`/${originalImageId}`) ? imageDetail : state });
    }
  });

  const result = await adapter.getState({ projectId: 'project-a' });
  assert.equal(result.assets[0].versions[0].promptPreview, originalVersion.promptPreview);
  assert.equal(result.assets[0].versions[1].promptPreview, null);
  assert.equal(result.assets[0].versions[0].revisionInstruction, null);
  assert.equal(Object.hasOwn(result.assets[0].versions[0], 'prompt'), false);
  assert.equal((await adapter.getImageDetail({ projectId: 'project-a', imageId: originalImageId })).prompt, imageDetail.prompt);
  assert.deepEqual(calls.map(({ url, init }) => [url, init.method]), [
    ['/api/projects/project-a/gallery', 'GET'],
    [`/api/projects/project-a/gallery/${originalImageId}`, 'GET']
  ]);
  assert.equal(
    adapter.imageUrl({ projectId: 'project-a', imageId: originalImageId }),
    `/api/projects/project-a/gallery/${originalImageId}/content`
  );
});

test('gallery adapter binds current-version and revision mutations to project and selected images', async () => {
  const calls = [];
  const bridgeCalls = [];
  const adapter = new GalleryAdapter({
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith('/current')) {
        return response({ ok: true, data: {
          version: 1,
          projectId: 'project-a',
          assetId: asset.assetId,
          imageId: revisionImageId,
          currentImageId: revisionImageId
        } });
      }
      return response({ ok: true, data: {
        version: 1,
        projectId: 'project-a',
        batchId,
        status: 'queued',
        imageIds: [childImageId]
      } });
    },
    bridge: {
      async prepareGalleryImageRevision(input) {
        bridgeCalls.push(input);
        return { ok: true, data: {
          projectId: 'project-a',
          batchId,
          copied: true,
          codexOpened: true,
          sessionDispatched: true,
          dispatchMode: 'codex-desktop-task'
        } };
      }
    }
  });

  assert.equal((await adapter.setCurrent({ projectId: 'project-a', imageId: revisionImageId })).assetId, asset.assetId);
  const receipt = await adapter.createRevision({
    projectId: 'project-a',
    imageIds: [originalImageId],
    instruction: '  修复左手，其他部分保持不变  '
  });
  assert.equal(receipt.batchId, batchId);
  assert.deepEqual(receipt.imageIds, [childImageId]);
  assert.deepEqual(JSON.parse(calls[1].init.body), {
    imageIds: [originalImageId],
    instruction: '修复左手，其他部分保持不变'
  });
  assert.deepEqual(await adapter.prepareRevision({ projectId: 'project-a', batchId }), {
    available: true,
    prepared: true,
    projectId: 'project-a',
    batchId,
    copied: true,
    codexOpened: true,
    sessionDispatched: true,
    dispatchMode: 'codex-desktop-task'
  });
  assert.deepEqual(bridgeCalls, [{ projectId: 'project-a', batchId }]);
  assert.deepEqual(calls.map(({ url, init }) => [url, init.method]), [
    [`/api/projects/project-a/gallery/${revisionImageId}/current`, 'POST'],
    ['/api/projects/project-a/gallery/revisions', 'POST']
  ]);

  const browserOnly = new GalleryAdapter();
  assert.deepEqual(await browserOnly.prepareRevision({ projectId: 'project-a', batchId }), {
    available: false,
    prepared: false
  });
  const crossedBridge = new GalleryAdapter({
    bridge: {
      async prepareGalleryImageRevision() {
        return { ok: true, data: {
          projectId: 'project-b', batchId, copied: true, codexOpened: true,
          sessionDispatched: true, dispatchMode: 'codex-desktop-task'
        } };
      }
    }
  });
  await assert.rejects(
    () => crossedBridge.prepareRevision({ projectId: 'project-a', batchId }),
    { code: 'INVALID_RESPONSE' }
  );
});

test('gallery adapter rejects prompt leaks, unsafe ids, crossed data and incoherent version state', async () => {
  const expectCode = async (promise, code) => assert.rejects(promise, (error) => {
    assert.equal(error instanceof GalleryAdapterError, true);
    assert.equal(error.code, code);
    return true;
  });
  const leakedState = {
    ...state,
    assets: [{
      ...asset,
      versions: [{ ...originalVersion, prompt: '完整队列提示词不应进入列表' }, revisionVersion]
    }]
  };
  const leaked = new GalleryAdapter({ fetchImpl: async () => response({ ok: true, data: leakedState }) });
  await expectCode(leaked.getState({ projectId: 'project-a' }), 'INVALID_RESPONSE');

  const crossed = new GalleryAdapter({
    fetchImpl: async (url) => response({
      ok: true,
      data: url.endsWith(`/${originalImageId}`)
        ? { ...imageDetail, projectId: 'project-b' }
        : { ...state, projectId: 'project-b' }
    })
  });
  await expectCode(crossed.getState({ projectId: 'project-a' }), 'PROJECT_MISMATCH');
  await expectCode(crossed.getImageDetail({ projectId: 'project-a', imageId: originalImageId }), 'PROJECT_MISMATCH');
  await expectCode(crossed.getState({ projectId: '../escape' }), 'INVALID_PROJECT_ID');
  assert.throws(() => crossed.imageUrl({ projectId: 'project-a', imageId: '../secret' }), { code: 'INVALID_IMAGE_ID' });

  const incoherent = new GalleryAdapter({
    fetchImpl: async () => response({ ok: true, data: {
      ...state,
      assets: [{ ...asset, pendingReviewCount: 0 }]
    } })
  });
  await expectCode(incoherent.getState({ projectId: 'project-a' }), 'INVALID_RESPONSE');
});
