import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';

import { toPublicHttpError } from '../src/server/public-http-error.mjs';
import { createApiRouteHandler } from '../src/server/routes/api-routes.mjs';
import {
  HttpError,
  MAX_BATCH_BODY_BYTES,
  decodeUploadFilename,
  exactRequestKeys,
  readJsonBody,
  requireEmptyBody,
  requireMethod,
  sendJson,
  validateReferenceUploadLength
} from '../src/server/server-http.mjs';
import { GalleryServiceError } from '../src/server/gallery/errors.mjs';

const PROJECT_ID = 'project-a';
const IMAGE_ID = `img-${'a'.repeat(64)}`;
const BATCH_ID = `rev-batch-${'b'.repeat(32)}`;
const REQUEST_ID = 'e'.repeat(32);
const DERIVATION_REQUEST_ID = 'f'.repeat(32);
const EXTERNAL_ASSET_ID = `external-${'c'.repeat(32)}`;
const DELETION_ID = `gallery-delete-${'d'.repeat(32)}`;
const GROUP_ID = `grp-${'f'.repeat(64)}`;
const INTERACTION_ID = '1'.repeat(32);

const createRequest = ({ method = 'GET', body = null, headers = {}, url = undefined } = {}) => {
  const encoded = body === null
    ? []
    : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')];
  const request = Readable.from(encoded);
  request.method = method;
  if (url !== undefined) request.url = url;
  request.headers = {
    ...(body === null ? {} : { 'content-type': 'application/json' }),
    ...headers
  };
  return request;
};

const createResponse = () => {
  const result = { status: null, headers: {}, bytes: Buffer.alloc(0) };
  return {
    result,
    writeHead(status, headers = {}) {
      result.status = status;
      result.headers = headers;
    },
    end(body = '') {
      result.bytes = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
    }
  };
};

const jsonBody = (response) => JSON.parse(response.result.bytes.toString('utf8'));

const createHandler = () => createApiRouteHandler({
  HttpError,
  MAX_BATCH_BODY_BYTES,
  decodeUploadFilename,
  exactRequestKeys,
  readJsonBody,
  requireEmptyBody,
  requireMethod,
  sendJson,
  validateReferenceUploadLength
});

test('gallery browse routes keep reads generation-bound and echo structural trace headers', async () => {
  const calls = [];
  const page = {
    version: 1,
    projectId: PROJECT_ID,
    projectMode: 'ordinary',
    generation: 'a'.repeat(64),
    sync: { status: 'ready', updatedAt: '2026-09-14T00:00:00.000Z' },
    items: [],
    page: { offset: 48, limit: 48, total: 48, nextOffset: null }
  };
  const services = {
    projectExecutionCoordinator: {
      withGalleryMutationAdmission: async (projectId, operation) => {
        calls.push(['admit', projectId]);
        return operation();
      }
    },
    galleryService: {
      listBrowseWithTrace: async (input) => {
        calls.push(['read', input]);
        return {
          page,
          headers: {
            'x-ka-gallery-interaction-id': input.interactionId,
            'x-ka-gallery-recursive-scans': '0',
            'x-ka-gallery-original-image-reads': '0'
          }
        };
      },
      rebuildBrowseProjection: async (input) => {
        calls.push(['rebuild', input]);
        return { version: 1, projectId: PROJECT_ID, generation: page.generation, itemCount: 48 };
      },
      getBrowseMaintenanceStatus: async (input) => {
        calls.push(['maintenance', input]);
        return {
          version: 1, projectId: PROJECT_ID, state: 'running', phase: 'publishing',
          processed: 1, total: 2, startedAt: '2026-09-14T00:00:00.000Z',
          updatedAt: '2026-09-14T00:00:01.000Z', completedAt: null, error: null
        };
      }
    }
  };
  const browseUrl = `/api/projects/${PROJECT_ID}/gallery/browse?limit=48&offset=48&types=characters&query=hero&view=styles&entityId=hero&generation=${page.generation}`;
  const response = createResponse();
  await createHandler()(
    createRequest({ url: browseUrl, headers: { 'x-ka-gallery-interaction-id': INTERACTION_ID } }),
    response,
    `/api/projects/${PROJECT_ID}/gallery/browse`,
    services
  );
  assert.equal(response.result.status, 200);
  assert.equal(response.result.headers['x-ka-gallery-interaction-id'], INTERACTION_ID);
  assert.equal(response.result.headers['x-ka-gallery-recursive-scans'], '0');
  assert.equal(response.result.headers['x-ka-gallery-original-image-reads'], '0');
  assert.deepEqual(calls[0], ['read', {
    projectId: PROJECT_ID,
    interactionId: INTERACTION_ID,
    limit: '48',
    offset: '48',
    query: 'hero',
    types: ['characters'],
    view: 'styles',
    entityId: 'hero',
    expectedGeneration: page.generation
  }]);

  const maintenanceResponse = createResponse();
  await createHandler()(
    createRequest(),
    maintenanceResponse,
    `/api/projects/${PROJECT_ID}/gallery/browse/maintenance`,
    services
  );
  assert.equal(maintenanceResponse.result.status, 200);
  assert.equal(jsonBody(maintenanceResponse).data.phase, 'publishing');
  assert.deepEqual(calls[1], ['maintenance', { projectId: PROJECT_ID }]);

  const rebuildResponse = createResponse();
  await createHandler()(
    createRequest({ method: 'POST', headers: { 'x-ka-gallery-interaction-id': INTERACTION_ID } }),
    rebuildResponse,
    `/api/projects/${PROJECT_ID}/gallery/browse/rebuild`,
    services
  );
  assert.equal(rebuildResponse.result.status, 200);
  assert.deepEqual(calls.slice(2), [
    ['admit', PROJECT_ID],
    ['rebuild', { projectId: PROJECT_ID, interactionId: INTERACTION_ID }]
  ]);
});

test('gallery batch routes accept selections larger than the ordinary JSON body limit', async () => {
  const imageIds = Array.from(
    { length: 1_000 },
    (_, index) => `img-${index.toString(16).padStart(64, '0')}`
  );
  const services = {
    galleryService: {},
    galleryRevisionService: {
      createDerivation: async (input) => ({
        version: 1,
        projectId: input.projectId,
        batchId: BATCH_ID,
        status: 'queued',
        imageIds: [],
        sourceImageIds: input.imageIds,
        preset: { id: input.presetId }
      })
    }
  };
  const response = createResponse();

  await createHandler()(
    createRequest({
      method: 'POST',
      body: { imageIds, presetId: 'character-turnaround', requestId: REQUEST_ID }
    }),
    response,
    `/api/projects/${PROJECT_ID}/gallery/derivations`,
    services
  );

  assert.equal(response.result.status, 202);
  assert.equal(jsonBody(response).data.sourceImageIds.length, imageIds.length);
});

test('gallery creation routes require canonical request ids before calling services', async () => {
  const services = {
    galleryService: {},
    galleryRevisionService: {
      createBatch: async () => assert.fail('invalid revision request must not reach the service'),
      createDerivation: async () => assert.fail('invalid derivation request must not reach the service')
    }
  };
  for (const [resource, body] of [
    ['revisions', { imageIds: [IMAGE_ID], instruction: 'fix' }],
    ['derivations', {
      imageIds: [IMAGE_ID], presetId: 'character-turnaround', requestId: REQUEST_ID.toUpperCase()
    }]
  ]) {
    await assert.rejects(
      createHandler()(
        createRequest({ method: 'POST', body }),
        createResponse(),
        `/api/projects/${PROJECT_ID}/gallery/${resource}`,
        services
      ),
      (error) => error instanceof HttpError && error.code === 'INVALID_GALLERY_REQUEST_ID'
    );
  }
});

test('derived-group revision route binds the group, source version, and canonical request id', async () => {
  const calls = [];
  const services = {
    galleryService: {},
    galleryRevisionService: {
      createDerivedGroupRevision: async (input) => {
        calls.push(input);
        return {
          version: 2,
          projectId: input.projectId,
          batchId: BATCH_ID,
          status: 'queued',
          imageIds: [IMAGE_ID],
          concurrency: 3,
          groupId: input.groupId,
          purpose: 'turnaround',
          sourceImageId: input.imageId
        };
      }
    }
  };
  const response = createResponse();

  await createHandler()(
    createRequest({
      method: 'POST',
      body: {
        imageId: IMAGE_ID,
        instruction: '修正三视图手部',
        requestId: REQUEST_ID
      }
    }),
    response,
    `/api/projects/${PROJECT_ID}/gallery/groups/${GROUP_ID}/revisions`,
    services
  );

  assert.equal(response.result.status, 202);
  assert.equal(jsonBody(response).data.groupId, GROUP_ID);
  assert.deepEqual(calls, [{
    projectId: PROJECT_ID,
    groupId: GROUP_ID,
    imageId: IMAGE_ID,
    instruction: '修正三视图手部',
    requestId: REQUEST_ID
  }]);
});

test('gallery pool configuration route reads and updates the project concurrency', async () => {
  const calls = [];
  const services = {
    galleryService: {},
    galleryImagegenPoolConfigStore: {
      get: async (input) => {
        calls.push(['get', input]);
        return { version: 1, configured: 3, effective: 2 };
      },
      update: async (input) => {
        calls.push(['update', input]);
        return { version: 1, configured: input.concurrency, effective: input.concurrency };
      }
    }
  };
  const handler = createHandler();
  const getResponse = createResponse();
  await handler(createRequest(), getResponse, `/api/projects/${PROJECT_ID}/gallery/pool-config`, services);
  assert.equal(jsonBody(getResponse).data.effective, 2);
  const putResponse = createResponse();
  await handler(createRequest({ method: 'PUT', body: { concurrency: 4 } }), putResponse,
    `/api/projects/${PROJECT_ID}/gallery/pool-config`, services);
  assert.equal(jsonBody(putResponse).data.configured, 4);
  assert.deepEqual(calls, [
    ['get', { projectId: PROJECT_ID }],
    ['update', { projectId: PROJECT_ID, concurrency: 4 }]
  ]);
});

test('gallery revision reference upload is isolated from ordinary gallery and Prompt Studio routes', async () => {
  const calls = [];
  const referenceId = `img-${'e'.repeat(64)}`;
  const services = {
    galleryService: {},
    galleryRevisionReferenceStore: {
      importImage: async (input) => {
        calls.push(input);
        for await (const _chunk of input.stream) { /* consume request */ }
        return {
          referenceId,
          sourceName: input.filename,
          size: 68,
          sha256: 'e'.repeat(64),
          createdAt: '2026-08-19T02:03:04.000Z'
        };
      }
    }
  };
  const handler = createHandler();
  const response = createResponse();
  await handler(createRequest({
    method: 'PUT',
    body: 'png bytes',
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': '9',
      'x-ka-filename': encodeURIComponent('supplement.png')
    }
  }), response, `/api/projects/${PROJECT_ID}/gallery/revision-references`, services);
  assert.equal(response.result.status, 201);
  assert.equal(jsonBody(response).data.referenceId, referenceId);
  assert.equal(calls[0].projectId, PROJECT_ID);
  assert.equal(calls[0].filename, 'supplement.png');
});

test('trash and revision-reference media support bodyless HEAD without widening write routes', async () => {
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const referenceId = `img-${'e'.repeat(64)}`;
  const calls = [];
  const image = { bytes, etag: '"protected-media"' };
  const services = {
    galleryService: {
      readTrashImage: async (input) => { calls.push(['trash', input]); return image; }
    },
    galleryRevisionReferenceStore: {
      readImage: async (input) => { calls.push(['reference', input]); return image; }
    }
  };
  const handler = createHandler();
  const trashHead = createResponse();
  await handler(createRequest({ method: 'HEAD' }), trashHead,
    `/api/projects/${PROJECT_ID}/gallery/trash/${DELETION_ID}/${IMAGE_ID}/content`, services);
  const referenceHead = createResponse();
  await handler(createRequest({ method: 'HEAD' }), referenceHead,
    `/api/projects/${PROJECT_ID}/gallery/revision-references/${referenceId}/content`, services);

  for (const response of [trashHead, referenceHead]) {
    assert.equal(response.result.status, 200);
    assert.equal(response.result.headers['content-type'], 'image/png');
    assert.equal(response.result.headers['content-length'], bytes.length);
    assert.equal(response.result.bytes.length, 0);
  }
  assert.deepEqual(calls, [
    ['trash', { projectId: PROJECT_ID, deletionId: DELETION_ID, imageId: IMAGE_ID }],
    ['reference', { projectId: PROJECT_ID, referenceId }]
  ]);
  await assert.rejects(handler(createRequest({ method: 'POST' }), createResponse(),
    `/api/projects/${PROJECT_ID}/gallery/trash/${DELETION_ID}/${IMAGE_ID}/content`, services),
  (error) => error.code === 'METHOD_NOT_ALLOWED');
});

test('gallery import, binding, deletion and project trash routes preserve their binary and mutation contracts', async () => {
  const calls = [];
  const admissions = [];
  const targetGeneration = '9'.repeat(64);
  const services = {
    projectExecutionCoordinator: {
      withGalleryMutationAdmission: async (projectId, operation) => {
        admissions.push(projectId);
        return operation();
      }
    },
    galleryImportService: {
      listImportTargets: async (input) => {
        calls.push(['targets', input]);
        return {
          version: 2,
          projectId: PROJECT_ID,
          generation: targetGeneration,
          sourceFingerprint: null,
          catalogStatus: 'none',
          catalogSource: null,
          message: null,
          targets: [],
          page: { offset: 0, limit: 50, total: 0, nextOffset: null },
          importPolicy: {
            galleryEmpty: true, allowExternal: true, allowBound: false, defaultMode: 'external'
          }
        };
      },
      importImage: async (input) => {
        calls.push(['import', { ...input, stream: 'request-stream' }]);
        for await (const _chunk of input.stream) { /* consume upload */ }
        return { version: 1, projectId: PROJECT_ID, imageId: IMAGE_ID, importId: 'e'.repeat(32) };
      },
      bindExternalAsset: async (input) => { calls.push(['bind', input]); return { version: 1 }; },
      unbindExternalAsset: async (input) => { calls.push(['unbind', input]); return { version: 1 }; }
    },
    galleryService: {
      deleteImages: async (input) => { calls.push(['delete', input]); return { version: 1, deletionId: DELETION_ID }; },
      listTrash: async (input) => { calls.push(['trash', input]); return { version: 1, projectId: PROJECT_ID, entries: [] }; },
      restoreTrash: async (input) => { calls.push(['restore', input]); return { version: 1, deletionId: DELETION_ID }; },
      permanentlyDeleteTrash: async (input) => { calls.push(['purge', input]); return { version: 1, deletionId: DELETION_ID }; }
    }
  };
  const handler = createHandler();

  const targets = createResponse();
  await handler(createRequest({ url: `/api/projects/${PROJECT_ID}/gallery/import-targets?query=abc&limit=20&generation=${targetGeneration}` }),
    targets, `/api/projects/${PROJECT_ID}/gallery/import-targets`, services);
  assert.equal(targets.result.status, 200);

  const imported = createResponse();
  await handler(createRequest({
    method: 'PUT', body: 'png-bytes',
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': '9',
      'x-ka-filename': encodeURIComponent('外部图.png'),
      'x-ka-import-id': 'e'.repeat(32),
      'x-ka-import-mode': 'bound',
      'x-ka-target-asset-type': 'characters',
      'x-ka-target-asset-id': 'CHR-001-S07'
    }
  }), imported, `/api/projects/${PROJECT_ID}/gallery/imports`, services);
  assert.equal(imported.result.status, 201);

  const binding = createResponse();
  await handler(createRequest({ method: 'PUT', body: {
    targetAssetType: 'characters', targetAssetId: 'CHR-001-S07'
  } }), binding, `/api/projects/${PROJECT_ID}/gallery/external-assets/${EXTERNAL_ASSET_ID}/binding`, services);
  const unbinding = createResponse();
  await handler(createRequest({ method: 'DELETE' }), unbinding,
    `/api/projects/${PROJECT_ID}/gallery/external-assets/${EXTERNAL_ASSET_ID}/binding`, services);

  const deleted = createResponse();
  await handler(createRequest({ method: 'POST', body: { imageId: IMAGE_ID, scope: 'branch' } }),
    deleted, `/api/projects/${PROJECT_ID}/gallery/deletions`, services);
  const trash = createResponse();
  await handler(createRequest(), trash, `/api/projects/${PROJECT_ID}/gallery/trash`, services);
  const restored = createResponse();
  await handler(createRequest({ method: 'POST' }), restored,
    `/api/projects/${PROJECT_ID}/gallery/trash/${DELETION_ID}/restore`, services);
  const purged = createResponse();
  await handler(createRequest({ method: 'DELETE' }), purged,
    `/api/projects/${PROJECT_ID}/gallery/trash/${DELETION_ID}`, services);

  assert.deepEqual(calls.map(([kind]) => kind), [
    'targets', 'import', 'bind', 'unbind', 'delete', 'trash', 'restore', 'purge'
  ]);
  assert.deepEqual(calls[0][1], {
    projectId: PROJECT_ID,
    limit: '20',
    query: 'abc',
    expectedGeneration: targetGeneration
  });
  assert.equal(calls[1][1].filename, '外部图.png');
  assert.equal(calls[1][1].targetAssetId, 'CHR-001-S07');
  assert.deepEqual(admissions, [PROJECT_ID, PROJECT_ID, PROJECT_ID, PROJECT_ID]);
});

test('gallery API dispatches list, on-demand prompt detail, current selection, and revision creation', async () => {
  const calls = [];
  const mutationAdmissions = [];
  let mutationAdmissionActive = false;
  const services = {
    projectExecutionCoordinator: {
      withGalleryMutationAdmission: async (projectId, operation) => {
        mutationAdmissions.push(projectId);
        mutationAdmissionActive = true;
        try {
          return await operation();
        } finally {
          mutationAdmissionActive = false;
        }
      }
    },
    galleryService: {
      list: async (input) => {
        calls.push(['list', input]);
        return {
          version: 1,
          projectId: PROJECT_ID,
          assets: [{
            assetId: 'CHAR-0001',
            currentImageId: IMAGE_ID,
            promptPreview: 'portrait preview',
            promptAvailable: true
          }]
        };
      },
      getImage: async (input) => {
        calls.push(['detail', input]);
        return {
          version: 1,
          projectId: PROJECT_ID,
          imageId: IMAGE_ID,
          prompt: 'full exact prompt only loaded for this image',
          promptSource: 'exact',
          promptAvailable: true
        };
      },
      setCurrent: async (input) => {
        assert.equal(mutationAdmissionActive, true);
        calls.push(['current', input]);
        return {
          version: 1,
          projectId: PROJECT_ID,
          assetId: 'CHAR-0001',
          imageId: IMAGE_ID,
          currentImageId: IMAGE_ID
        };
      }
    },
    galleryRevisionService: {
      createBatch: async (input) => {
        calls.push(['revision', input]);
        return {
          version: 1,
          projectId: PROJECT_ID,
          batchId: BATCH_ID,
          status: 'queued',
          imageIds: [`img-${'c'.repeat(64)}`]
        };
      },
      listDerivationPresets: (input) => {
        calls.push(['derivation-presets', input]);
        return { version: 1, presets: [{ id: 'character-turnaround' }] };
      },
      createDerivation: async (input) => {
        calls.push(['derivation', input]);
        return {
          version: 1,
          projectId: PROJECT_ID,
          batchId: BATCH_ID,
           status: 'queued',
           imageIds: [`img-${'d'.repeat(64)}`],
           sourceImageIds: [IMAGE_ID],
           preset: { id: 'character-turnaround' }
        };
      }
    }
  };
  const handler = createHandler();

  const list = createResponse();
  await handler(
    createRequest(),
    list,
    `/api/projects/${PROJECT_ID}/gallery`,
    services
  );
  assert.equal(list.result.status, 200);
  assert.equal(jsonBody(list).data.assets[0].promptPreview, 'portrait preview');
  assert.equal(list.result.bytes.includes('full exact prompt'), false);

  const detail = createResponse();
  await handler(
    createRequest(),
    detail,
    `/api/projects/${PROJECT_ID}/gallery/${IMAGE_ID}`,
    services
  );
  assert.equal(detail.result.status, 200);
  assert.equal(jsonBody(detail).data.prompt, 'full exact prompt only loaded for this image');

  const current = createResponse();
  await handler(
    createRequest({ method: 'POST', body: { requestId: REQUEST_ID } }),
    current,
    `/api/projects/${PROJECT_ID}/gallery/${IMAGE_ID}/current`,
    services
  );
  assert.equal(current.result.status, 200);
  assert.equal(jsonBody(current).data.currentImageId, IMAGE_ID);
  assert.deepEqual(mutationAdmissions, [PROJECT_ID]);

  const revisions = createResponse();
  await handler(
    createRequest({
      method: 'POST',
      body: {
        imageIds: [IMAGE_ID],
        instruction: 'Keep everything except the eye color.',
        requestId: REQUEST_ID
      }
    }),
    revisions,
    `/api/projects/${PROJECT_ID}/gallery/revisions`,
    services
  );
  assert.equal(revisions.result.status, 202);
  assert.equal(jsonBody(revisions).data.batchId, BATCH_ID);

  const presets = createResponse();
  await handler(
    createRequest(),
    presets,
    `/api/projects/${PROJECT_ID}/gallery/derivation-presets`,
    services
  );
  assert.equal(presets.result.status, 200);
  assert.equal(jsonBody(presets).data.presets[0].id, 'character-turnaround');

  const derivation = createResponse();
  await handler(
      createRequest({
        method: 'POST',
        body: {
          imageIds: [IMAGE_ID],
          presetId: 'character-turnaround',
          requestId: DERIVATION_REQUEST_ID
        }
      }),
    derivation,
    `/api/projects/${PROJECT_ID}/gallery/derivations`,
    services
  );
  assert.equal(derivation.result.status, 202);
    assert.deepEqual(jsonBody(derivation).data.sourceImageIds, [IMAGE_ID]);
  assert.deepEqual(calls, [
    ['list', { projectId: PROJECT_ID }],
    ['detail', { projectId: PROJECT_ID, imageId: IMAGE_ID }],
    ['current', { projectId: PROJECT_ID, imageId: IMAGE_ID, operationId: REQUEST_ID }],
    ['revision', {
      projectId: PROJECT_ID,
      imageIds: [IMAGE_ID],
      instruction: 'Keep everything except the eye color.',
      requestId: REQUEST_ID
    }],
    ['derivation-presets', { projectId: PROJECT_ID }],
      ['derivation', {
        projectId: PROJECT_ID,
        imageIds: [IMAGE_ID],
        presetId: 'character-turnaround',
        requestId: DERIVATION_REQUEST_ID
      }]
  ]);
});

test('gallery API lists explicit image groups for one visual asset', async () => {
  const calls = [];
  const services = {
    galleryService: {
      listImageGroups: async (input) => {
        calls.push(input);
        return {
          version: 1,
          projectId: PROJECT_ID,
          assetId: 'CHAR-0001',
          groups: [{ groupId: GROUP_ID, purpose: 'primary' }]
        };
      }
    }
  };
  const response = createResponse();

  await createHandler()(
    createRequest(),
    response,
    `/api/projects/${PROJECT_ID}/gallery/assets/CHAR-0001/groups`,
    services
  );

  assert.equal(response.result.status, 200);
  assert.equal(jsonBody(response).data.groups[0].groupId, GROUP_ID);
  assert.deepEqual(calls, [{ projectId: PROJECT_ID, assetId: 'CHAR-0001' }]);
});

test('gallery API reads one image group with explicit current and history versions', async () => {
  const calls = [];
  const services = {
    galleryService: {
      getImageGroup: async (input) => {
        calls.push(input);
        return {
          version: 1,
          projectId: PROJECT_ID,
          groupId: GROUP_ID,
          purpose: 'primary',
          currentVersion: { imageId: IMAGE_ID },
          historyVersions: []
        };
      }
    }
  };
  const response = createResponse();

  await createHandler()(
    createRequest(),
    response,
    `/api/projects/${PROJECT_ID}/gallery/groups/${GROUP_ID}`,
    services
  );

  assert.equal(response.result.status, 200);
  assert.equal(jsonBody(response).data.currentVersion.imageId, IMAGE_ID);
  assert.deepEqual(jsonBody(response).data.historyVersions, []);
  assert.deepEqual(calls, [{ projectId: PROJECT_ID, groupId: GROUP_ID }]);
});

test('gallery API reads one image group current-version pointer without history', async () => {
  const calls = [];
  const services = {
    galleryService: {
      getImageGroupCurrentVersion: async (input) => {
        calls.push(input);
        return {
          version: 1,
          projectId: PROJECT_ID,
          groupId: GROUP_ID,
          purpose: 'primary',
          currentVersionId: IMAGE_ID,
          currentVersion: { imageId: IMAGE_ID }
        };
      }
    }
  };
  const response = createResponse();

  await createHandler()(
    createRequest(),
    response,
    `/api/projects/${PROJECT_ID}/gallery/groups/${GROUP_ID}/current`,
    services
  );

  assert.equal(response.result.status, 200);
  assert.equal(jsonBody(response).data.currentVersionId, IMAGE_ID);
  assert.equal(Object.hasOwn(jsonBody(response).data, 'historyVersions'), false);
  assert.deepEqual(calls, [{ projectId: PROJECT_ID, groupId: GROUP_ID }]);
});

test('gallery API forwards a generation-bound image-group history page', async () => {
  const calls = [];
  const generation = 'a'.repeat(64);
  const services = {
    galleryService: {
      listImageGroupHistory: async (input) => {
        calls.push(input);
        return {
          version: 1,
          projectId: PROJECT_ID,
          groupId: GROUP_ID,
          purpose: 'primary',
          generation,
          versions: [],
          page: { offset: 24, limit: 24, total: 24, nextOffset: null }
        };
      }
    }
  };
  const response = createResponse();

  await createHandler()(
    createRequest({ url: `/api/projects/${PROJECT_ID}/gallery/groups/${GROUP_ID}/history?limit=24&offset=24&generation=${generation}` }),
    response,
    `/api/projects/${PROJECT_ID}/gallery/groups/${GROUP_ID}/history`,
    services
  );

  assert.equal(response.result.status, 200);
  assert.equal(jsonBody(response).data.generation, generation);
  assert.deepEqual(calls, [{
    projectId: PROJECT_ID,
    groupId: GROUP_ID,
    limit: '24',
    offset: '24',
    expectedGeneration: generation
  }]);
});

test('gallery revision API exposes persistent list, detail, and redispatch contracts', async () => {
  const calls = [];
  const batchStatus = {
    version: 1,
    projectId: PROJECT_ID,
    batchId: BATCH_ID,
    kind: 'revision',
    status: 'waiting_idle',
    reason: 'pipeline_locked',
    message: '正在等待项目流水线空闲',
    createdAt: '2026-08-09T00:00:00.000Z',
    updatedAt: '2026-08-09T00:00:01.000Z',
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
  const services = {
    galleryService: {},
    galleryRevisionService: {
      listBatchStatuses: async (input) => {
        calls.push(['list', input]);
        return { version: 1, projectId: PROJECT_ID, batches: [batchStatus] };
      },
      getBatchStatus: async (input) => {
        calls.push(['detail', input]);
        return batchStatus;
      },
      redispatchBatch: async (input) => {
        calls.push(['redispatch', input]);
        return { ...batchStatus, status: 'queued', reason: 'queued', canDispatch: true };
      },
      recoverBatch: async (input) => {
        calls.push(['recover', input]);
        return { ...batchStatus, status: 'queued', reason: 'queued', canDispatch: true };
      },
      retryPreparation: async (input) => {
        calls.push(['preparation-retry', input]);
        return { version: 1, projectId: PROJECT_ID, batchId: BATCH_ID, restarted: 2 };
      }
    }
  };
  const handler = createHandler();

  const list = createResponse();
  await handler(createRequest(), list, `/api/projects/${PROJECT_ID}/gallery/revisions`, services);
  assert.equal(list.result.status, 200);
  assert.equal(jsonBody(list).data.batches[0].status, 'waiting_idle');

  const detail = createResponse();
  await handler(createRequest(), detail, `/api/projects/${PROJECT_ID}/gallery/revisions/${BATCH_ID}`, services);
  assert.equal(detail.result.status, 200);
  assert.equal(jsonBody(detail).data.batchId, BATCH_ID);

  const redispatch = createResponse();
  await handler(
    createRequest({ method: 'POST' }),
    redispatch,
    `/api/projects/${PROJECT_ID}/gallery/revisions/${BATCH_ID}/redispatch`,
    services
  );
  assert.equal(redispatch.result.status, 202);
  assert.equal(jsonBody(redispatch).data.canDispatch, true);
  const recovery = createResponse();
  await handler(
    createRequest({ method: 'POST' }),
    recovery,
    `/api/projects/${PROJECT_ID}/gallery/revisions/${BATCH_ID}/recover`,
    services
  );
  assert.equal(recovery.result.status, 202);
  assert.equal(jsonBody(recovery).data.canDispatch, true);
  const preparationRetry = createResponse();
  await handler(
    createRequest({ method: 'POST' }),
    preparationRetry,
    `/api/projects/${PROJECT_ID}/gallery/revisions/${BATCH_ID}/preparation-retry`,
    services
  );
  assert.equal(preparationRetry.result.status, 202);
  assert.equal(jsonBody(preparationRetry).data.restarted, 2);
  assert.deepEqual(calls, [
    ['list', { projectId: PROJECT_ID }],
    ['detail', { projectId: PROJECT_ID, batchId: BATCH_ID }],
    ['redispatch', { projectId: PROJECT_ID, batchId: BATCH_ID }],
    ['recover', { projectId: PROJECT_ID, batchId: BATCH_ID }],
    ['preparation-retry', { projectId: PROJECT_ID, batchId: BATCH_ID }]
  ]);
});

test('gallery image content is served as immutable PNG and supports conditional ETag reads', async () => {
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let reads = 0;
  const services = {
    galleryService: {
      readImage: async (input) => {
        reads += 1;
        assert.deepEqual(input, { projectId: PROJECT_ID, imageId: IMAGE_ID });
        return {
          bytes,
          etag: '"gallery-image-etag"',
          lastModified: 'Sun, 09 Aug 2026 12:00:00 GMT'
        };
      }
    }
  };
  const handler = createHandler();

  const first = createResponse();
  await handler(
    createRequest(),
    first,
    `/api/projects/${PROJECT_ID}/gallery/${IMAGE_ID}/content`,
    services
  );
  assert.equal(first.result.status, 200);
  assert.equal(first.result.headers['content-type'], 'image/png');
  assert.equal(first.result.headers['x-content-type-options'], 'nosniff');
  assert.equal(first.result.headers.etag, '"gallery-image-etag"');
  assert.match(first.result.headers['cache-control'], /immutable/u);
  assert.deepEqual(first.result.bytes, bytes);

  const conditional = createResponse();
  await handler(
    createRequest({ headers: { 'if-none-match': '"gallery-image-etag"' } }),
    conditional,
    `/api/projects/${PROJECT_ID}/gallery/${IMAGE_ID}/content`,
    services
  );
  assert.equal(conditional.result.status, 304);
  assert.equal(conditional.result.headers.etag, '"gallery-image-etag"');
  assert.equal(conditional.result.bytes.length, 0);
  assert.equal(reads, 2);
});

test('gallery routes reject injected revision fields and malformed image identifiers before service calls', async () => {
  let revisionCalls = 0;
  let imageCalls = 0;
  const services = {
    galleryService: {
      getImage: async () => {
        imageCalls += 1;
      }
    },
    galleryRevisionService: {
      createBatch: async () => {
        revisionCalls += 1;
      }
    }
  };
  const handler = createHandler();

  await assert.rejects(
    handler(
      createRequest({
        method: 'POST',
        body: {
          imageIds: [IMAGE_ID],
          instruction: 'valid',
          projectRoot: 'C:\\outside\\secret'
        }
      }),
      createResponse(),
      `/api/projects/${PROJECT_ID}/gallery/revisions`,
      services
    ),
    (error) => error instanceof HttpError
      && error.status === 400
      && error.code === 'INVALID_REQUEST'
  );
  await assert.rejects(
    handler(
      createRequest(),
      createResponse(),
      `/api/projects/${PROJECT_ID}/gallery/img-not-a-real-id`,
      services
    ),
    (error) => error instanceof HttpError
      && error.status === 404
      && error.code === 'NOT_FOUND'
  );
  assert.equal(revisionCalls, 0);
  assert.equal(imageCalls, 0);
});

test('gallery list route validates and forwards bounded pagination and search parameters', async () => {
  const generation = 'a'.repeat(64);
  const calls = [];
  const services = {
    galleryService: {
      list: async (input) => {
        calls.push(input);
        return {
          version: 2,
          projectId: PROJECT_ID,
          assets: [],
          page: { offset: 48, limit: 48, total: 48, nextOffset: null }
        };
      }
    }
  };
  const handler = createHandler();
  const response = createResponse();
  await handler(
    createRequest({
      url: `/api/projects/${PROJECT_ID}/gallery?limit=48&offset=48&query=%E9%9B%A8%E5%A4%9C&types=scenes%2Cprops&refresh=1&generation=${generation}`
    }),
    response,
    `/api/projects/${PROJECT_ID}/gallery`,
    services
  );
  assert.equal(response.result.status, 200);
  assert.deepEqual(calls, [{
    projectId: PROJECT_ID,
    limit: '48',
    offset: '48',
    query: '雨夜',
    types: ['scenes', 'props'],
    refresh: true,
    expectedGeneration: generation
  }]);

  await assert.rejects(
    handler(
      createRequest({ url: `/api/projects/${PROJECT_ID}/gallery?limit=48&limit=49` }),
      createResponse(),
      `/api/projects/${PROJECT_ID}/gallery`,
      services
    ),
    (error) => error instanceof HttpError
      && error.status === 400
      && error.code === 'INVALID_GALLERY_QUERY'
  );
  await assert.rejects(
    handler(
      createRequest({ url: `/api/projects/${PROJECT_ID}/gallery?unknown=1` }),
      createResponse(),
      `/api/projects/${PROJECT_ID}/gallery`,
      services
    ),
    (error) => error instanceof HttpError
      && error.status === 400
      && error.code === 'INVALID_GALLERY_QUERY'
  );
});

test('thumbnail route serves immutable PNGs and preserves typed generator failures as HTTP 503', async () => {
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const handler = createHandler();
  const response = createResponse();
  await handler(
    createRequest(),
    response,
    `/api/projects/${PROJECT_ID}/gallery/${IMAGE_ID}/thumbnail`,
    {
      galleryService: {
        readThumbnail: async () => ({
          bytes,
          etag: '"thumbnail-etag"',
          lastModified: 'Mon, 10 Aug 2026 00:00:00 GMT'
        })
      }
    }
  );
  assert.equal(response.result.status, 200);
  assert.equal(response.result.headers['content-type'], 'image/png');
  assert.match(response.result.headers['cache-control'], /immutable/u);
  assert.deepEqual(response.result.bytes, bytes);

  await assert.rejects(
    handler(
      createRequest(),
      createResponse(),
      `/api/projects/${PROJECT_ID}/gallery/${IMAGE_ID}/thumbnail`,
      {
        galleryService: {
          readThumbnail: async () => {
            throw new GalleryServiceError(
              'GALLERY_THUMBNAIL_UNAVAILABLE',
              'thumbnail runtime unavailable',
              { status: 503 }
            );
          }
        }
      }
    ),
    (error) => {
      const publicError = toPublicHttpError(error);
      return publicError instanceof HttpError
        && publicError.status === 503
        && publicError.code === 'GALLERY_THUMBNAIL_UNAVAILABLE';
    }
  );
});

test('preview route serves immutable lossless WebP with exact GET and HEAD semantics', async () => {
  const bytes = Buffer.from('RIFFpreview-WEBP');
  const calls = [];
  const handler = createHandler();
  const services = {
    galleryService: {
      readPreview: async (input) => {
        calls.push(input);
        return {
          bytes,
          etag: '"preview-etag"',
          lastModified: 'Tue, 11 Aug 2026 00:00:00 GMT'
        };
      }
    }
  };
  const resource = `/api/projects/${PROJECT_ID}/gallery/${IMAGE_ID}/preview`;
  const getResponse = createResponse();
  await handler(createRequest(), getResponse, resource, services);
  assert.equal(getResponse.result.status, 200);
  assert.equal(getResponse.result.headers['content-type'], 'image/webp');
  assert.equal(getResponse.result.headers.etag, '"preview-etag"');
  assert.deepEqual(getResponse.result.bytes, bytes);

  const headResponse = createResponse();
  await handler(createRequest({ method: 'HEAD' }), headResponse, resource, services);
  assert.equal(headResponse.result.status, 200);
  assert.equal(headResponse.result.headers['content-length'], bytes.length);
  assert.equal(headResponse.result.bytes.length, 0);

  const conditional = createResponse();
  await handler(createRequest({ headers: { 'if-none-match': '"preview-etag"' } }), conditional, resource, services);
  assert.equal(conditional.result.status, 304);
  assert.equal(conditional.result.bytes.length, 0);
  assert.equal(calls.length, 3);

  await assert.rejects(
    handler(createRequest({ method: 'POST' }), createResponse(), resource, services),
    (error) => error instanceof HttpError && error.status === 405
  );
  assert.equal(calls.length, 3);
});

test('asset version route forwards a generation-bound bounded page', async () => {
  const generation = 'f'.repeat(64);
  const calls = [];
  const handler = createHandler();
  const response = createResponse();
  await handler(
    createRequest({
      url: `/api/projects/${PROJECT_ID}/gallery/assets/CHAR-001-EP1/versions?limit=50&offset=50&generation=${generation}`
    }),
    response,
    `/api/projects/${PROJECT_ID}/gallery/assets/CHAR-001-EP1/versions`,
    {
      galleryService: {
        listVersions: async (input) => {
          calls.push(input);
          return {
            version: 2,
            projectId: PROJECT_ID,
            assetId: 'CHAR-001-EP1',
            generation,
            asset: { assetId: 'CHAR-001-EP1' },
            versions: [],
            page: { limit: 50, offset: 50, total: 50, nextOffset: null }
          };
        }
      }
    }
  );
  assert.equal(response.result.status, 200);
  assert.deepEqual(calls, [{
    projectId: PROJECT_ID,
    assetId: 'CHAR-001-EP1',
    limit: '50',
    offset: '50',
    expectedGeneration: generation
  }]);
  await assert.rejects(
    handler(
      createRequest({
        url: `/api/projects/${PROJECT_ID}/gallery/assets/CHAR-001-EP1/versions?generation=bad`
      }),
      createResponse(),
      `/api/projects/${PROJECT_ID}/gallery/assets/CHAR-001-EP1/versions`,
      { galleryService: { listVersions: async () => null } }
    ),
    (error) => error instanceof HttpError
      && error.status === 400
      && error.code === 'INVALID_GALLERY_QUERY'
  );
});
