import assert from 'node:assert/strict';
import test from 'node:test';

import {
  GalleryAdapter,
  GalleryAdapterError
} from '../src/ui/services/gallery-adapter.mjs';
import {
  galleryActionAvailability,
  normalizeGalleryOperationPolicy
} from '../src/ui/services/gallery-adapter-operation-policy.mjs';

const originalImageId = `img-${'a'.repeat(64)}`;
const revisionImageId = `img-${'b'.repeat(64)}`;
const childImageId = `img-${'d'.repeat(64)}`;
const batchId = `rev-batch-${'c'.repeat(32)}`;
const requestId = 'e'.repeat(32);
const primaryGroupId = `grp-${'f'.repeat(64)}`;
const derivedGroupId = `grp-${'1'.repeat(64)}`;
const secondDerivedGroupId = `grp-${'2'.repeat(64)}`;
const secondDerivedImageId = `img-${'2'.repeat(64)}`;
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
const groupVersion = ({ imageId, groupId, parentImageId, purpose = 'primary' }) => {
  const { promptPreview: _promptPreview, ...version } = originalVersion;
  return {
    ...version,
    imageId,
    groupId,
    assetId: 'CHAR-001-EP1',
    parentImageId,
    ...(purpose === 'primary' ? {} : { outputPurpose: purpose })
  };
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
const batchStatus = {
  version: 1,
  projectId: 'project-a',
  batchId,
  kind: 'revision',
  status: 'waiting_idle',
  reason: 'pipeline_locked',
  message: 'waiting for the project pipeline lock',
  createdAt: '2026-08-09T13:00:00.000Z',
  updatedAt: '2026-08-09T13:01:00.000Z',
  nextRetryAt: null,
  dispatchAttempts: 1,
  canDispatch: false,
  canRedispatch: false,
  pending: 1,
  active: 0,
  completed: 0,
  failed: 0,
  total: 1
};
const response = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { 'content-type': 'application/json' }
});

test('gallery adapter accepts independently imported cross-season image provenance', async () => {
  const imported = { ...originalVersion, backend: 'imported', originKind: 'cross_season' };
  const adapter = new GalleryAdapter({ fetchImpl: async () => response({ ok: true,
    data: { ...state, assets: [{ ...asset, pendingReviewCount: 0, versions: [imported] }] } }) });
  const result = await adapter.getState({ projectId: 'project-a' });
  assert.equal(result.assets[0].versions[0].originKind, 'cross_season');
  assert.equal(result.assets[0].currentImageId, originalImageId);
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
  assert.deepEqual(result.assets[0].derivationMembers, []);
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
  assert.equal(
    adapter.thumbnailUrl({ projectId: 'project-a', imageId: originalImageId }),
    `/api/projects/project-a/gallery/${originalImageId}/thumbnail`
  );
  assert.equal(
    adapter.previewUrl({ projectId: 'project-a', imageId: originalImageId }),
    `/api/projects/project-a/gallery/${originalImageId}/preview`
  );
});

test('gallery adapter lists one primary group and independent derived-purpose groups', async () => {
  const calls = [];
  const adapter = new GalleryAdapter({
    fetchImpl: async (url, init) => {
      calls.push([url, init.method]);
      return response({ ok: true, data: {
        version: 3,
        projectId: 'project-a',
        assetId: 'CHAR-001-EP1',
        groups: [{
          groupId: primaryGroupId,
          groupType: 'primary',
          purpose: 'primary',
          assetId: 'CHAR-001-EP1',
          assetName: '赵媛',
          assetType: 'characters',
          currentVersionId: originalImageId,
          currentVersion: groupVersion({
            imageId: originalImageId, groupId: primaryGroupId, parentImageId: null
          }),
          versionCount: 2,
          historyVersionCount: 1
        }, {
          groupId: derivedGroupId,
          groupType: 'derived',
          purpose: 'turnaround',
          assetId: 'CHAR-001-EP1',
          assetName: '赵媛',
          assetType: 'characters',
          currentVersionId: childImageId,
          currentVersion: groupVersion({
            imageId: childImageId,
            groupId: derivedGroupId,
            parentImageId: originalImageId,
            purpose: 'turnaround'
          }),
          versionCount: 1,
          historyVersionCount: 0
        }, {
          groupId: secondDerivedGroupId,
          groupType: 'derived',
          purpose: 'expression-sheet',
          assetId: 'CHAR-001-EP1',
          assetName: '赵媛',
          assetType: 'characters',
          currentVersionId: secondDerivedImageId,
          currentVersion: groupVersion({
            imageId: secondDerivedImageId,
            groupId: secondDerivedGroupId,
            parentImageId: originalImageId,
            purpose: 'expression-sheet'
          }),
          versionCount: 1,
          historyVersionCount: 0
        }]
      } });
    }
  });

  const result = await adapter.listImageGroups({
    projectId: 'project-a', assetId: 'CHAR-001-EP1'
  });

  assert.equal(result.groups[0].groupId, primaryGroupId);
  assert.equal(result.groups[0].currentVersion.imageId, originalImageId);
  assert.equal(result.groups[1].groupType, 'derived');
  assert.equal(result.groups[1].purpose, 'turnaround');
  assert.equal(result.groups[2].groupId, secondDerivedGroupId);
  assert.equal(result.groups[2].purpose, 'expression-sheet');
  assert.notEqual(result.groups[1].groupId, result.groups[2].groupId);
  assert.notEqual(result.groups[1].currentVersionId, result.groups[2].currentVersionId);
  assert.deepEqual(calls, [[
    '/api/projects/project-a/gallery/assets/CHAR-001-EP1/groups', 'GET'
  ]]);
});

test('gallery adapter creates a replayable revision inside one explicit derived group', async () => {
  const calls = [];
  const adapter = new GalleryAdapter({
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return response({ ok: true, data: {
        version: 2,
        projectId: 'project-a',
        batchId,
        status: 'queued',
        imageIds: [revisionImageId],
        concurrency: 3,
        groupId: derivedGroupId,
        purpose: 'turnaround',
        sourceImageId: childImageId
      } });
    }
  });

  const receipt = await adapter.createDerivedGroupRevision({
    projectId: 'project-a',
    groupId: derivedGroupId,
    imageId: childImageId,
    instruction: '  修正三视图手部  ',
    requestId
  });

  assert.equal(receipt.groupId, derivedGroupId);
  assert.equal(receipt.sourceImageId, childImageId);
  assert.deepEqual(calls.map(({ url, init }) => [url, init.method, JSON.parse(init.body)]), [[
    `/api/projects/project-a/gallery/groups/${derivedGroupId}/revisions`,
    'POST',
    { imageId: childImageId, instruction: '修正三视图手部', requestId }
  ]]);
});

test('gallery adapter reads validated image group detail with explicit history', async () => {
  const adapter = new GalleryAdapter({
    fetchImpl: async () => response({ ok: true, data: {
      version: 1,
      projectId: 'project-a',
      groupId: primaryGroupId,
      groupType: 'primary',
      purpose: 'primary',
      assetId: 'CHAR-001-EP1',
      assetName: '赵媛',
      assetType: 'characters',
      currentVersionId: originalImageId,
      currentVersion: {
        imageId: originalImageId,
        groupId: primaryGroupId,
        assetId: 'CHAR-001-EP1',
        parentImageId: null,
        createdAt: '2026-08-09T12:00:00.000Z',
        reviewStatus: 'current'
      },
      historyVersions: [{
        imageId: revisionImageId,
        groupId: primaryGroupId,
        assetId: 'CHAR-001-EP1',
        parentImageId: originalImageId,
        createdAt: '2026-08-09T13:00:00.000Z',
        reviewStatus: 'history'
      }]
    } })
  });

  const result = await adapter.getImageGroup({
    projectId: 'project-a', groupId: primaryGroupId
  });

  assert.equal(result.currentVersion.imageId, originalImageId);
  assert.deepEqual(result.historyVersions.map((version) => version.imageId), [revisionImageId]);
});

test('gallery adapter reads a validated group current-version pointer without history', async () => {
  const adapter = new GalleryAdapter({
    fetchImpl: async () => response({ ok: true, data: {
      version: 1,
      projectId: 'project-a',
      groupId: primaryGroupId,
      purpose: 'primary',
      currentVersionId: originalImageId,
      currentVersion: {
        imageId: originalImageId,
        groupId: primaryGroupId,
        assetId: 'CHAR-001-EP1',
        parentImageId: null,
        createdAt: '2026-08-09T12:00:00.000Z',
        reviewStatus: 'current'
      }
    } })
  });

  const result = await adapter.getImageGroupCurrentVersion({
    projectId: 'project-a', groupId: primaryGroupId
  });

  assert.equal(result.currentVersionId, originalImageId);
  assert.equal(Object.hasOwn(result, 'historyVersions'), false);
});

test('gallery adapter reads one stable 24-item image-group history page', async () => {
  const calls = [];
  const generation = '9'.repeat(64);
  const historyVersion = {
    ...groupVersion({
      imageId: revisionImageId,
      groupId: primaryGroupId,
      parentImageId: originalImageId
    }),
    createdAt: '2026-08-09T13:00:00.000Z',
    reviewStatus: 'history'
  };
  const adapter = new GalleryAdapter({
    fetchImpl: async (url, init) => {
      calls.push([url, init.method]);
      return response({ ok: true, data: {
        version: 1,
        projectId: 'project-a',
        groupId: primaryGroupId,
        purpose: 'primary',
        generation,
        versions: [historyVersion],
        page: { offset: 24, limit: 24, total: 25, nextOffset: null }
      } });
    }
  });

  const result = await adapter.listImageGroupHistory({
    projectId: 'project-a',
    groupId: primaryGroupId,
    limit: 24,
    offset: 24,
    expectedGeneration: generation
  });

  assert.deepEqual(result.versions.map((version) => version.imageId), [revisionImageId]);
  assert.deepEqual(calls, [[
    `/api/projects/project-a/gallery/groups/${primaryGroupId}/history?limit=24&offset=24&generation=${generation}`,
    'GET'
  ]]);
});

test('gallery adapter uploads binary imports and exposes binding, deletion, and recycle-bin operations', async () => {
  const calls = [];
  const deletionId = `gallery-delete-${'e'.repeat(32)}`;
  const externalAssetId = `external-${'f'.repeat(32)}`;
  const adapter = new GalleryAdapter({
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (url.includes('/import-targets?')) return response({ ok: true, data: {
        version: 2,
        projectId: 'project-a',
        generation: '6'.repeat(64),
        sourceFingerprint: '7'.repeat(64),
        catalogStatus: 'available',
        catalogSource: 'current-formal-assets',
        message: null,
        targets: [{
          assetKey: 'characters:CHR-001-S07', assetType: 'characters',
          assetId: 'CHR-001-S07', assetName: '刘备（朝服）', hasGalleryImage: true
        }],
        page: { offset: 0, limit: 50, total: 1, nextOffset: null },
        importPolicy: {
          galleryEmpty: false, allowExternal: true, allowBound: true, defaultMode: 'external'
        }
      } });
      if (url.endsWith('/trash') && init.method === 'GET') return response({ ok: true, data: {
        version: 1,
        projectId: 'project-a',
        entries: [{
          deletionId,
          scope: 'branch',
          imageIds: [originalImageId],
          previewImageId: originalImageId,
          assetId: 'CHAR-001-EP1',
          assetName: '赵媛',
          assetType: 'characters',
          originKinds: ['generation'],
          versionCount: 1,
          descendantCount: 0,
          deletedAt: '2026-08-25T00:00:00.000Z',
          purgeAt: '2026-09-01T00:00:00.000Z',
          canRestore: true,
          versions: [{
            imageId: originalImageId,
            versionId: originalImageId,
            assetKey: 'characters:CHAR-001-EP1',
            groupId: primaryGroupId,
            purpose: 'primary',
            parentImageId: null,
            sourceImageId: null,
            wasCurrent: true
          }]
        }]
      } });
      return response({ ok: true, data: { version: 1, projectId: 'project-a' } });
    }
  });
  const targets = await adapter.listImportTargets({ projectId: 'project-a' });
  assert.equal(targets.targets[0].assetId, 'CHR-001-S07');
  const file = new File([new Uint8Array([1, 2, 3])], '导入.png', { type: 'image/png' });
  await adapter.importGalleryImage({
    projectId: 'project-a', file, importId: '1'.repeat(32), mode: 'bound',
    targetAssetType: 'characters', targetAssetId: 'CHR-001-S07'
  });
  await adapter.bindExternalAsset({
    projectId: 'project-a', externalAssetId,
    targetAssetType: 'characters', targetAssetId: 'CHR-001-S07'
  });
  await adapter.unbindExternalAsset({ projectId: 'project-a', externalAssetId });
  await adapter.deleteGalleryImages({
    projectId: 'project-a', imageId: originalImageId, scope: 'branch'
  });
  const trash = await adapter.listTrash({ projectId: 'project-a' });
  assert.equal(trash.entries[0].deletionId, deletionId);
  await adapter.restoreTrash({ projectId: 'project-a', deletionId });
  await adapter.permanentlyDeleteTrash({ projectId: 'project-a', deletionId });
  assert.equal(
    adapter.trashImageUrl({ projectId: 'project-a', deletionId, imageId: originalImageId }),
    `/api/projects/project-a/gallery/trash/${deletionId}/${originalImageId}/content`
  );
  assert.deepEqual(calls.map(({ url, init }) => [url.split('?')[0], init.method]), [
    ['/api/projects/project-a/gallery/import-targets', 'GET'],
    ['/api/projects/project-a/gallery/imports', 'PUT'],
    [`/api/projects/project-a/gallery/external-assets/${externalAssetId}/binding`, 'PUT'],
    [`/api/projects/project-a/gallery/external-assets/${externalAssetId}/binding`, 'DELETE'],
    ['/api/projects/project-a/gallery/deletions', 'POST'],
    ['/api/projects/project-a/gallery/trash', 'GET'],
    [`/api/projects/project-a/gallery/trash/${deletionId}/restore`, 'POST'],
    [`/api/projects/project-a/gallery/trash/${deletionId}`, 'DELETE']
  ]);
  assert.equal(calls[1].init.body, file);
  assert.equal(calls[1].init.headers['x-ka-target-asset-id'], 'CHR-001-S07');
});

test('gallery adapter derives grouped members from legacy inline derivation summaries', async () => {
  const legacyTurnaround = {
    ...revisionVersion,
    outputPurpose: 'turnaround',
    derivationTitle: '角色三视图'
  };
  const adapter = new GalleryAdapter({
    fetchImpl: async () => response({ ok: true, data: {
      version: 1,
      projectId: 'project-a',
      assets: [{ ...asset, versions: [originalVersion, legacyTurnaround] }]
    } })
  });
  const result = await adapter.getState({ projectId: 'project-a' });
  assert.equal(result.assets[0].derivationMembers.length, 1);
  assert.equal(result.assets[0].derivationMembers[0].imageId, legacyTurnaround.imageId);
  assert.equal(result.assets[0].derivationMembers[0].derivationPresetId, null);
});

test('gallery adapter requests and validates bounded server-side pages', async () => {
  const generation = '1'.repeat(64);
  const calls = [];
  const adapter = new GalleryAdapter({
    fetchImpl: async (url, init) => {
      calls.push([url, init.method]);
      return response({ ok: true, data: {
        version: 2,
        projectId: 'project-a',
        generation,
        assets: [asset],
        page: { offset: 0, limit: 48, total: 1, nextOffset: null }
      } });
    }
  });
  const page = await adapter.listPage({
    projectId: 'project-a',
    types: ['characters'],
    query: '赵媛',
    limit: 48,
    offset: 0,
    refresh: true
  });
  assert.equal(page.page.total, 1);
  assert.equal(page.generation, generation);
  assert.equal(page.assets[0].versions[0].integrityStatus, 'available');
  assert.equal(page.assets[0].versions[0].lineageStatus, 'root');
  assert.match(calls[0][0], /limit=48/u);
  assert.match(calls[0][0], /types=characters/u);
  assert.match(calls[0][0], /refresh=1/u);

  await assert.rejects(
    () => adapter.listPage({
      projectId: 'project-a', types: ['characters'], query: '', limit: 48, offset: 48
    }),
    { code: 'INVALID_GALLERY_PAGE' }
  );

  await assert.rejects(
    () => adapter.listPage({
      projectId: 'project-a', types: ['characters'], query: '', limit: 101, offset: 0
    }),
    { code: 'INVALID_GALLERY_PAGE' }
  );
});

test('gallery adapter carries one interaction id through browse reads and projection rebuilds', async () => {
  const generation = '7'.repeat(64);
  const interactionId = '8'.repeat(32);
  const calls = [];
  const item = {
    galleryStyleId: `style-${'9'.repeat(32)}`,
    entityId: 'hero',
    entity: {
      entityId: 'hero',
      name: '赵媛',
      defaultStyleId: `style-${'9'.repeat(32)}`,
      defaultReason: '常服是基础形态'
    },
    name: '常服',
    assetType: 'characters',
    assetId: 'CHAR-001-EP1',
    imageAssetId: 'CHAR-001-EP1',
    currentImageId: originalImageId,
    coverImageId: originalImageId,
    versionCount: 2,
    pendingReviewCount: 1,
    entityStyleCount: null,
    source: {
      creationProjectId: 'project-a',
      creationSeasonNumber: null,
      firstFormalProjectId: 'project-a',
      firstFormalSeasonNumber: null,
      firstFormalAssetId: 'CHAR-001-EP1',
      firstFormalAssetType: 'characters',
      currentProjectId: null,
      currentSeasonNumber: null
    },
    sortKey: '00\n赵媛\n常服',
    searchText: '赵媛\n常服\nchar-001-ep1'
  };
  const adapter = new GalleryAdapter({
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return url.endsWith('/browse/rebuild')
        ? response({ ok: true, data: {
          version: 1, projectId: 'project-a', generation, itemCount: 1
        } })
        : url.endsWith('/browse/maintenance')
          ? response({ ok: true, data: {
            version: 1, projectId: 'project-a', state: 'running', phase: 'publishing',
            processed: 1, total: 2, startedAt: '2026-09-14T00:00:00.000Z',
            updatedAt: '2026-09-14T00:00:01.000Z', completedAt: null, error: null
          } })
        : response({ ok: true, data: {
          version: 1,
          projectId: 'project-a',
          projectMode: 'ordinary',
          generation,
          sync: { status: 'ready', updatedAt: '2026-09-14T00:00:00.000Z' },
          items: [item],
          page: { offset: 0, limit: 48, total: 1, nextOffset: null }
        } });
    }
  });
  const controller = new AbortController();
  const page = await adapter.listBrowsePage({
    projectId: 'project-a',
    types: ['characters'],
    query: '赵媛',
    limit: 48,
    offset: 0,
    view: 'styles',
    entityId: 'hero',
    interactionId,
    signal: controller.signal
  });
  assert.equal(page.items[0].versionCount, 2);
  assert.equal(page.items[0].entity.name, '赵媛');
  assert.equal(calls[0].init.headers['x-ka-gallery-interaction-id'], interactionId);
  assert.equal(calls[0].init.signal, controller.signal);
  assert.match(calls[0].url, /gallery\/browse\?/u);
  assert.match(calls[0].url, /types=characters/u);
  assert.match(calls[0].url, /view=styles/u);
  assert.match(calls[0].url, /entityId=hero/u);
  const rebuilt = await adapter.rebuildBrowseProjection({ projectId: 'project-a', interactionId });
  assert.equal(rebuilt.generation, generation);
  assert.equal(calls[1].init.method, 'POST');
  assert.equal(calls[1].init.headers['x-ka-gallery-interaction-id'], interactionId);
  const maintenance = await adapter.getBrowseMaintenanceStatus({ projectId: 'project-a' });
  assert.equal(maintenance.phase, 'publishing');
  assert.equal(calls[2].init.method, 'GET');
});

test('gallery adapter binds later version pages to a stable generation', async () => {
  const generation = 'e'.repeat(64);
  const calls = [];
  const adapter = new GalleryAdapter({
    fetchImpl: async (url, init) => {
      calls.push([url, init.method]);
      return response({ ok: true, data: {
        version: 2,
        projectId: 'project-a',
        assetId: asset.assetId,
        generation,
        asset: {
          ...asset,
          versionCount: 51,
          versionGeneration: generation
        },
        versions: [revisionVersion],
        page: { offset: 50, limit: 50, total: 51, nextOffset: null }
      } });
    }
  });
  const page = await adapter.listVersions({
    projectId: 'project-a',
    assetId: asset.assetId,
    limit: 50,
    offset: 50,
    expectedGeneration: generation
  });
  assert.equal(page.generation, generation);
  assert.match(calls[0][0], new RegExp(`generation=${generation}`, 'u'));
  await assert.rejects(
    () => adapter.listVersions({
      projectId: 'project-a', assetId: asset.assetId, limit: 50, offset: 50
    }),
    { code: 'INVALID_GALLERY_PAGE' }
  );
});

test('gallery adapter binds current-version and revision mutations to project and selected images', async () => {
  const calls = [];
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
      if (url.endsWith('/derivation-presets')) {
        return response({ ok: true, data: {
          version: 1,
          presets: [{
            id: 'character-turnaround',
            version: 1,
            title: '角色三视图',
            assetType: 'characters',
            sourcePurpose: 'primary',
            outputPurpose: 'turnaround',
            description: '固定三视图预设'
          }]
        } });
      }
      if (url.endsWith('/derivations')) {
        return response({ ok: true, data: {
          version: 2,
          projectId: 'project-a',
          batchId,
          status: 'queued',
          imageIds: [childImageId],
          preset: {
            id: 'character-turnaround',
            version: 1,
            title: '角色三视图',
            assetType: 'characters',
            sourcePurpose: 'primary',
            outputPurpose: 'turnaround',
            description: '固定三视图预设'
          },
           sourceImageIds: [originalImageId],
           targets: [{
             sourceImageId: originalImageId,
             imageId: childImageId,
             groupId: derivedGroupId,
             purpose: 'turnaround'
           }]
        } });
      }
      return response({ ok: true, data: {
        version: 1,
        projectId: 'project-a',
        batchId,
        status: 'queued',
        imageIds: [childImageId]
      } });
    }
  });

  assert.equal((await adapter.setCurrent({
    projectId: 'project-a', imageId: revisionImageId, requestId
  })).assetId, asset.assetId);
  assert.deepEqual(JSON.parse(calls[0].init.body), { requestId });
  const receipt = await adapter.createRevision({
    projectId: 'project-a',
    imageIds: [originalImageId],
    instruction: '  修复左手，其他部分保持不变  ',
    requestId
  });
  assert.equal(receipt.batchId, batchId);
  assert.deepEqual(receipt.imageIds, [childImageId]);
  assert.deepEqual(JSON.parse(calls[1].init.body), {
    imageIds: [originalImageId],
    instruction: '修复左手，其他部分保持不变',
    requestId
  });
  const presets = await adapter.listDerivationPresets({ projectId: 'project-a' });
  assert.equal(presets.presets[0].id, 'character-turnaround');
   const derivation = await adapter.createDerivation({
     projectId: 'project-a',
     imageIds: [originalImageId],
     presetId: 'character-turnaround',
     requestId
   });
   assert.deepEqual(derivation.sourceImageIds, [originalImageId]);
   assert.equal(derivation.targets[0].groupId, derivedGroupId);
   const derivationBody = JSON.parse(calls[3].init.body);
   assert.deepEqual({ ...derivationBody, requestId: undefined }, {
     imageIds: [originalImageId],
     presetId: 'character-turnaround',
     requestId: undefined
   });
   assert.match(derivationBody.requestId, /^[a-f0-9]{32}$/u);
  assert.deepEqual(calls.map(({ url, init }) => [url, init.method]), [
    [`/api/projects/project-a/gallery/${revisionImageId}/current`, 'POST'],
    ['/api/projects/project-a/gallery/revisions', 'POST'],
    ['/api/projects/project-a/gallery/derivation-presets', 'GET'],
    ['/api/projects/project-a/gallery/derivations', 'POST']
  ]);

});

test('gallery adapter retries a lost revision response with the same request id and body', async () => {
  const bodies = [];
  const adapter = new GalleryAdapter({
    fetchImpl: async (_url, init) => {
      bodies.push(init.body);
      if (bodies.length === 1) throw new Error('connection reset after send');
      return response({ ok: true, data: {
        version: 1,
        projectId: 'project-a',
        batchId,
        status: 'queued',
        imageIds: [childImageId]
      } });
    }
  });
  await adapter.createRevision({
    projectId: 'project-a',
    imageIds: [originalImageId],
    instruction: 'fix',
    requestId
  });
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0], bodies[1]);
  assert.equal(JSON.parse(bodies[0]).requestId, requestId);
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

test('gallery adapter validates persistent revision status and preparation retry contracts', async () => {
  const calls = [];
  const adapter = new GalleryAdapter({
    fetchImpl: async (url, init) => {
      calls.push([url, init.method]);
      if (url.endsWith('/preparation-retry')) return response({
        ok: true,
        data: { version: 1, projectId: 'project-a', batchId, restarted: 1 }
      });
      return response({
        ok: true,
        data: url.endsWith('/revisions')
          ? { version: 1, projectId: 'project-a', batches: [batchStatus] }
          : { ...batchStatus, status: 'queued', reason: 'queued', canDispatch: true }
      });
    }
  });
  const list = await adapter.listRevisionBatches({ projectId: 'project-a' });
  assert.equal(list.batches[0].reason, 'pipeline_locked');
  assert.equal((await adapter.getRevisionBatch({ projectId: 'project-a', batchId })).batchId, batchId);
  assert.equal((await adapter.retryRevisionPreparation({ projectId: 'project-a', batchId })).restarted, 1);
  assert.deepEqual(calls, [
    ['/api/projects/project-a/gallery/revisions', 'GET'],
    [`/api/projects/project-a/gallery/revisions/${batchId}`, 'GET'],
    [`/api/projects/project-a/gallery/revisions/${batchId}/preparation-retry`, 'POST']
  ]);

  const manual = new GalleryAdapter({
    fetchImpl: async () => response({ ok: true, data: {
      version: 1,
      projectId: 'project-a',
      batches: [{
        ...batchStatus,
        status: 'dispatched',
        reason: 'manual_handoff',
        message: 'clipboard handoff awaits manual submission',
        canRedispatch: true
      }]
    } })
  });
  assert.equal(
    (await manual.listRevisionBatches({ projectId: 'project-a' })).batches[0].reason,
    'manual_handoff'
  );

  const blocked = new GalleryAdapter({
    fetchImpl: async () => response({ ok: true, data: {
      version: 2,
      projectId: 'project-a',
      batches: [{
        ...batchStatus,
        runtimeStatus: 'completed',
        projectIntegrityBlocked: true,
        recovery: {
          state: 'project_integrity_blocked', detected: 1, recovered: 0,
          retryQueued: 0, blocked: 1, attempt: 1, startedAt: null,
          nextRetryAt: null, message: 'formal output conflict'
        }
      }]
    } })
  });
  const blockedStatus = (await blocked.listRevisionBatches({ projectId: 'project-a' })).batches[0];
  assert.equal(blockedStatus.runtimeStatus, 'integrity_blocked');
  assert.equal(blockedStatus.projectIntegrityBlocked, true);

  const incoherentCapacity = new GalleryAdapter({
    fetchImpl: async () => response({ ok: true, data: {
      version: 2,
      projectId: 'project-a',
      batches: [{
        ...batchStatus,
        capacity: {
          laneLimit: 4, effective: 1, active: 4, available: 1, accountEffective: 4
        }
      }]
    } })
  });
  assert.equal(
    (await incoherentCapacity.listRevisionBatches({ projectId: 'project-a' })).batches[0].capacity,
    null
  );

  const invalid = new GalleryAdapter({
    fetchImpl: async () => response({ ok: true, data: {
      ...batchStatus,
      pending: 0
    } })
  });
  await assert.rejects(
    invalid.getRevisionBatch({ projectId: 'project-a', batchId }),
    { code: 'INVALID_RESPONSE' }
  );
});

test('gallery operation policy fails closed for malformed indexes and batch controls', () => {
  const raw = {
    version: 1,
    projectId: 'project-a',
    available: true,
    generation: {
      phase: 'running', projectIntegrityBlocked: false,
      secondsRemaining: null, pendingRebuild: false
    },
    projectIntegrityBlocked: false,
    referenceIndexComplete: true,
    protectedImageIds: [],
    protectedAssetKeys: [],
    blockedImageIds: [],
    blockedAssetKeys: [],
    message: ''
  };
  const policy = normalizeGalleryOperationPolicy(raw, 'project-a');
  assert.equal(galleryActionAvailability(policy, 'cancel').allowed, false);
  assert.equal(galleryActionAvailability(policy, 'cancel', {
    availableActions: ['cancel']
  }).allowed, true);
  assert.equal(normalizeGalleryOperationPolicy({
    ...raw, protectedImageIds: [originalImageId, originalImageId]
  }, 'project-a').available, false);
  const historicalCancellation = normalizeGalleryOperationPolicy({
    ...raw,
    generation: {
      ...raw.generation,
      phase: 'attention-required'
    }
  }, 'project-a');
  assert.equal(galleryActionAvailability(historicalCancellation, 'project_delete').allowed, true);
  assert.equal(galleryActionAvailability(historicalCancellation, 'external_workbook_replace').allowed, false);
});

test('gallery resource URLs preserve the existing non-empty base URL policy', () => {
  const imageId = `img-${'a'.repeat(64)}`;
  const deletionId = `gallery-delete-${'b'.repeat(32)}`;
  const baseUrl = 'http://127.0.0.1:4174';
  const adapter = new GalleryAdapter({
    baseUrl: `${baseUrl}///`,
    fetchImpl: async () => assert.fail('resource URLs must not make a request')
  });

  assert.equal(adapter.imageUrl({ projectId: 'project-a', imageId }),
    `${baseUrl}/api/projects/project-a/gallery/${imageId}/content`);
  assert.equal(adapter.thumbnailUrl({ projectId: 'project-a', imageId }),
    `${baseUrl}/api/projects/project-a/gallery/${imageId}/thumbnail`);
  assert.equal(adapter.previewUrl({ projectId: 'project-a', imageId }),
    `${baseUrl}/api/projects/project-a/gallery/${imageId}/preview`);
  assert.equal(adapter.trashImageUrl({ projectId: 'project-a', deletionId, imageId }),
    `${baseUrl}/api/projects/project-a/gallery/trash/${deletionId}/${imageId}/content`);
  assert.equal(adapter.revisionReferenceContentUrl({ projectId: 'project-a', referenceId: imageId }),
    `/api/projects/project-a/gallery/revision-references/${imageId}/content`);
  assert.equal(Object.keys(adapter).includes('listTrash'), false);
});

test('gallery adapter uploads Prompt-redraw references through the isolated binary route', async () => {
  const referenceId = `img-${'e'.repeat(64)}`;
  const calls = [];
  const adapter = new GalleryAdapter({
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return response({ ok: true, data: {
        referenceId,
        sourceName: 'lighting.png',
        size: 68,
        sha256: 'e'.repeat(64),
        createdAt: '2026-08-19T02:03:04.000Z'
      } });
    }
  });
  const file = Object.assign(new Blob(['png']), { name: 'lighting.png' });
  const uploaded = await adapter.uploadRevisionReference({ projectId: 'project-a', file });
  assert.equal(uploaded.referenceId, referenceId);
  assert.equal(calls[0].url, '/api/projects/project-a/gallery/revision-references');
  assert.equal(calls[0].init.method, 'PUT');
  assert.equal(calls[0].init.body, file);
  assert.match(adapter.revisionReferenceContentUrl({
    projectId: 'project-a', referenceId
  }), /\/gallery\/revision-references\/img-[a-f0-9]{64}\/content/u);
});

test('gallery adapter reads and updates bounded gallery pool concurrency', async () => {
  const calls = [];
  const adapter = new GalleryAdapter({
    fetchImpl: async (url, init) => {
      calls.push([url, init.method, init.body ?? null]);
      const configured = init.method === 'PUT' ? JSON.parse(init.body).concurrency : 3;
      return response({ ok: true, data: { version: 1, configured, effective: configured } });
    }
  });
  assert.equal((await adapter.getGalleryPoolConfig({ projectId: 'project-a' })).configured, 3);
  assert.equal((await adapter.updateGalleryPoolConfig({ projectId: 'project-a', concurrency: 4 })).configured, 4);
  assert.deepEqual(calls, [
    ['/api/projects/project-a/gallery/pool-config', 'GET', null],
    ['/api/projects/project-a/gallery/pool-config', 'PUT', JSON.stringify({ concurrency: 4 })]
  ]);
  await assert.rejects(adapter.updateGalleryPoolConfig({ projectId: 'project-a', concurrency: 0 }), {
    code: 'INVALID_GALLERY_CONCURRENCY'
  });
});
