import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import {
  GalleryRevisionServiceError,
  createGalleryRevisionService
} from '../src/server/gallery-revision-service.mjs';

const PROJECT_ID = 'project-a';
const PROJECT_ROOT = path.resolve('fixtures', PROJECT_ID);
const BATCH_ID = `rev-batch-${'a'.repeat(32)}`;
const OTHER_BATCH_ID = `rev-batch-${'b'.repeat(32)}`;
const PARENT_A = `img-${'1'.repeat(64)}`;
const PARENT_B = `img-${'2'.repeat(64)}`;
const CHILD_A = `img-${'3'.repeat(64)}`;
const CHILD_B = `img-${'4'.repeat(64)}`;
const SHA_A = '5'.repeat(64);
const SHA_B = '6'.repeat(64);
const FINGERPRINT_A = '7'.repeat(64);
const FINGERPRINT_B = '8'.repeat(64);
const ROOT_IDENTITY = 'project-root-identity-a';
const SOURCE_SIZE_A = 68;
const SOURCE_SIZE_B = 69;

const makeSource = ({
  imageId,
  assetKey,
  assetId,
  assetName,
  sourcePath,
  prompt,
  sha256,
  size,
  rootIdentity = ROOT_IDENTITY
}) => ({
  projectRoot: PROJECT_ROOT,
  rootIdentity,
  sourcePath,
  sha256,
  size,
  imageId,
  assetKey,
  assetId,
  assetName,
  assetType: 'characters',
  prompt
});

const sources = [
  makeSource({
    imageId: PARENT_A,
    assetKey: 'characters:CHAR-0001',
    assetId: 'CHAR-0001',
    assetName: 'Alpha',
    sourcePath: '输出/资产图/角色/CHAR-0001_Alpha.png',
    prompt: 'exact parent prompt',
    sha256: SHA_A,
    size: SOURCE_SIZE_A
  }),
  makeSource({
    imageId: PARENT_B,
    assetKey: 'characters:CHAR-0002',
    assetId: 'CHAR-0002',
    assetName: 'Beta',
    sourcePath: '输出/资产图/角色/CHAR-0002_Beta.png',
    prompt: null,
    sha256: SHA_B,
    size: SOURCE_SIZE_B
  })
];

const makeQueueItem = ({
  batchId = BATCH_ID,
  imageId = CHILD_A,
  sourceSha256 = SHA_A,
  inputFingerprint = FINGERPRINT_A,
  outputPath = `输出/资产图/返修/角色/CHAR-0001/${CHILD_A}.png`
} = {}) => ({ batchId, imageId, sourceSha256, inputFingerprint, outputPath });

const makeProgressState = (item, status, overrides = {}) => ({
  imageId: item.imageId,
  batchId: item.batchId,
  sourceSha256: item.sourceSha256,
  inputFingerprint: item.inputFingerprint,
  outputPath: item.outputPath,
  status,
  attempts: 1,
  terminal: false,
  ...overrides
});

const makeService = ({
  gallerySources = sources,
  identifyProjectRoot = async () => ({ projectRoot: PROJECT_ROOT, rootIdentity: ROOT_IDENTITY }),
  enqueueBatch = async () => ({
    batchId: BATCH_ID,
    items: [{ imageId: CHILD_A }, { imageId: CHILD_B }]
  }),
  queue = { items: [] },
  progress = { items: {} },
  events = []
} = {}) => createGalleryRevisionService({
  galleryService: {
    getRevisionSources: async (request) => {
      events.push(['sources', request]);
      return gallerySources;
    }
  },
  resolveProjectRoot: async (projectId) => {
    events.push(['root', projectId]);
    return { rootPath: PROJECT_ROOT };
  },
  materializeProjectRuntime: async (request) => {
    events.push(['materialize', request]);
  },
  identifyProjectRoot,
  enqueueBatch,
  readQueue: async (paths) => {
    events.push(['queue', paths]);
    return queue;
  },
  readProgress: async (paths) => {
    events.push(['progress', paths]);
    return progress;
  },
  makeBatchId: () => BATCH_ID
});

test('createBatch maps selected parent versions to new child jobs without changing their order', async () => {
  const events = [];
  let enqueueInput = null;
  const service = makeService({
    events,
    enqueueBatch: async (input) => {
      enqueueInput = input;
      return {
        batchId: BATCH_ID,
        items: [{ imageId: CHILD_A }, { imageId: CHILD_B }]
      };
    }
  });

  const result = await service.createBatch({
    projectId: PROJECT_ID,
    imageIds: [PARENT_A, PARENT_B],
    instruction: '  Make the rim light warmer.  '
  });

  assert.deepEqual(result, {
    version: 1,
    projectId: PROJECT_ID,
    batchId: BATCH_ID,
    status: 'queued',
    imageIds: [CHILD_A, CHILD_B]
  });
  assert.equal(events[0][0], 'materialize');
  assert.equal(enqueueInput.skillRoot, PROJECT_ROOT);
  assert.equal(enqueueInput.batchId, BATCH_ID);
  assert.deepEqual(enqueueInput.requests, [
    {
      assetKey: 'characters:CHAR-0001',
      assetId: 'CHAR-0001',
      assetName: 'Alpha',
      assetType: 'characters',
      parentImageId: PARENT_A,
      sourcePath: '输出/资产图/角色/CHAR-0001_Alpha.png',
      sourceSha256: SHA_A,
      sourceSize: SOURCE_SIZE_A,
      projectRootIdentity: ROOT_IDENTITY,
      basePrompt: 'exact parent prompt',
      revisionInstruction: 'Make the rim light warmer.'
    },
    {
      assetKey: 'characters:CHAR-0002',
      assetId: 'CHAR-0002',
      assetName: 'Beta',
      assetType: 'characters',
      parentImageId: PARENT_B,
      sourcePath: '输出/资产图/角色/CHAR-0002_Beta.png',
      sourceSha256: SHA_B,
      sourceSize: SOURCE_SIZE_B,
      projectRootIdentity: ROOT_IDENTITY,
      basePrompt: '',
      revisionInstruction: 'Make the rim light warmer.'
    }
  ]);
  assert.notDeepEqual(result.imageIds, [PARENT_A, PARENT_B]);
});

test('createDerivation binds every selected character source to one fixed turnaround batch', async () => {
  let enqueueInput = null;
  const service = makeService({
    enqueueBatch: async (input) => {
      enqueueInput = input;
      return { batchId: BATCH_ID, items: [{ imageId: CHILD_A }, { imageId: CHILD_B }] };
    }
  });

  assert.deepEqual(service.listDerivationPresets({ projectId: PROJECT_ID }), {
    version: 1,
    presets: [{
      id: 'character-turnaround',
      version: 1,
      title: '角色三视图',
      assetType: 'characters',
      sourcePurpose: 'primary',
      outputPurpose: 'turnaround',
      description: '以选中的角色图为参考图 1，生成同一角色的正面、严格侧面和背面全身设定图。'
    }]
  });
  const result = await service.createDerivation({
    projectId: PROJECT_ID,
    imageIds: [PARENT_A, PARENT_B],
    presetId: 'character-turnaround'
  });

  assert.equal(result.batchId, BATCH_ID);
  assert.deepEqual(result.imageIds, [CHILD_A, CHILD_B]);
  assert.deepEqual(result.sourceImageIds, [PARENT_A, PARENT_B]);
  assert.deepEqual(enqueueInput.requests, [
    {
      assetKey: 'characters:CHAR-0001',
      assetId: 'CHAR-0001',
      assetName: 'Alpha',
      assetType: 'characters',
      parentImageId: PARENT_A,
      sourcePath: '输出/资产图/角色/CHAR-0001_Alpha.png',
      sourceSha256: SHA_A,
      sourceSize: SOURCE_SIZE_A,
      projectRootIdentity: ROOT_IDENTITY,
      basePrompt: 'exact parent prompt',
      revisionInstruction: '内置衍生预设：角色三视图 v1',
      presetSnapshot: { id: 'character-turnaround', version: 1, title: '角色三视图' }
    },
    {
      assetKey: 'characters:CHAR-0002',
      assetId: 'CHAR-0002',
      assetName: 'Beta',
      assetType: 'characters',
      parentImageId: PARENT_B,
      sourcePath: '输出/资产图/角色/CHAR-0002_Beta.png',
      sourceSha256: SHA_B,
      sourceSize: SOURCE_SIZE_B,
      projectRootIdentity: ROOT_IDENTITY,
      basePrompt: '',
      revisionInstruction: '内置衍生预设：角色三视图 v1',
      presetSnapshot: { id: 'character-turnaround', version: 1, title: '角色三视图' }
    }
  ]);
});

test('revising a derivation preserves its preset and output-purpose grouping', async () => {
  let enqueueInput = null;
  const service = makeService({
    gallerySources: [{
      ...sources[0],
      outputPurpose: 'turnaround',
      derivation: {
        presetId: 'character-turnaround',
        presetVersion: 1,
        presetTitle: '角色三视图',
        outputPurpose: 'turnaround'
      }
    }],
    enqueueBatch: async (input) => {
      enqueueInput = input;
      return { batchId: BATCH_ID, items: [{ imageId: CHILD_A }] };
    }
  });

  await service.createBatch({
    projectId: PROJECT_ID,
    imageIds: [PARENT_A],
    instruction: '修正背面服装结构'
  });

  assert.equal(enqueueInput.requests[0].operation, 'derivation_revision');
  assert.deepEqual(enqueueInput.requests[0].presetSnapshot, {
    id: 'character-turnaround',
    version: 1,
    title: '角色三视图'
  });
});

test('createDerivation rejects non-character and derived turnaround sources', async () => {
  let enqueueCount = 0;
  const unsupported = [
    { source: { ...sources[0], assetType: 'props' }, code: 'DERIVATION_ASSET_UNSUPPORTED' },
    { source: { ...sources[0], outputPurpose: 'turnaround' }, code: 'DERIVATION_SOURCE_UNSUPPORTED' }
  ];
  for (const entry of unsupported) {
    const service = makeService({
      gallerySources: [entry.source],
      enqueueBatch: async () => { enqueueCount += 1; }
    });
    await assert.rejects(
        service.createDerivation({
          projectId: PROJECT_ID,
          imageIds: [PARENT_A],
          presetId: 'character-turnaround'
        }),
      (error) => error instanceof GalleryRevisionServiceError && error.code === entry.code
    );
  }
  assert.equal(enqueueCount, 0);
});

test('createBatch preserves an integrity rejection from queue construction', async () => {
  const changed = Object.assign(new Error('source or project root changed'), {
    code: 'REVISION_SOURCE_CHANGED'
  });
  const service = makeService({
    gallerySources: [sources[0]],
    enqueueBatch: async () => {
      throw changed;
    }
  });

  await assert.rejects(
    service.createBatch({
      projectId: PROJECT_ID,
      imageIds: [PARENT_A],
      instruction: 'Keep the selected source immutable.'
    }),
    (error) => error instanceof GalleryRevisionServiceError
      && error.code === 'REVISION_SOURCE_CHANGED'
      && error.status === 409
      && error.cause === changed
  );
});

test('createBatch fails closed when the canonical project root is unavailable', async () => {
  let enqueueCount = 0;
  const unavailable = Object.assign(new Error('project root disappeared'), { code: 'ENOENT' });
  const service = makeService({
    gallerySources: [sources[0]],
    identifyProjectRoot: async () => { throw unavailable; },
    enqueueBatch: async () => { enqueueCount += 1; }
  });

  await assert.rejects(
    service.createBatch({
      projectId: PROJECT_ID,
      imageIds: [PARENT_A],
      instruction: 'Keep the selected source immutable.'
    }),
    (error) => error instanceof GalleryRevisionServiceError
      && error.code === 'REVISION_PROJECT_UNAVAILABLE'
      && error.status === 503
      && error.cause === unavailable
  );
  assert.equal(enqueueCount, 0);
});

test('createBatch rejects empty, duplicate, oversized, and cross-project selections before enqueue', async () => {
  let enqueueCount = 0;
  const service = makeService({
    enqueueBatch: async () => {
      enqueueCount += 1;
      throw new Error('must not enqueue');
    }
  });
  const invalidCases = [
    { imageIds: [], instruction: 'valid', code: 'INVALID_GALLERY_SELECTION' },
    { imageIds: [PARENT_A, PARENT_A], instruction: 'valid', code: 'INVALID_GALLERY_SELECTION' },
    { imageIds: [PARENT_A], instruction: '   ', code: 'INVALID_REVISION_INSTRUCTION' },
    { imageIds: [PARENT_A], instruction: `valid\0unsafe`, code: 'INVALID_REVISION_INSTRUCTION' }
  ];
  for (const { code, ...input } of invalidCases) {
    await assert.rejects(
      service.createBatch({ projectId: PROJECT_ID, ...input }),
      (error) => error instanceof GalleryRevisionServiceError && error.code === code
    );
  }

  const crossProject = makeService({
    gallerySources: [{ ...sources[0], projectRoot: path.resolve('fixtures', 'project-b') }],
    enqueueBatch: async () => {
      enqueueCount += 1;
      throw new Error('must not enqueue');
    }
  });
  await assert.rejects(
    crossProject.createBatch({
      projectId: PROJECT_ID,
      imageIds: [PARENT_A],
      instruction: 'valid'
    }),
    (error) => error instanceof GalleryRevisionServiceError
      && error.code === 'REVISION_SOURCE_MISMATCH'
      && error.status === 409
  );
  const replacedRoot = makeService({
    gallerySources: [{ ...sources[0], rootIdentity: 'replacement-root-identity' }],
    enqueueBatch: async () => { enqueueCount += 1; }
  });
  await assert.rejects(
    replacedRoot.createBatch({
      projectId: PROJECT_ID,
      imageIds: [PARENT_A],
      instruction: 'valid'
    }),
    (error) => error instanceof GalleryRevisionServiceError
      && error.code === 'REVISION_SOURCE_MISMATCH'
  );
  assert.equal(enqueueCount, 0);
});

test('getBatchStatus reports ready, active, complete, and blocked states from queue ownership', async (t) => {
  const target = makeQueueItem();
  const other = makeQueueItem({
    batchId: OTHER_BATCH_ID,
    imageId: CHILD_B,
    sourceSha256: SHA_B,
    inputFingerprint: FINGERPRINT_B,
    outputPath: `输出/资产图/返修/角色/CHAR-0002/${CHILD_B}.png`
  });
  const cases = [
    {
      name: 'ready',
      queue: { items: [target] },
      progress: { items: {} },
      expected: { status: 'ready', pending: 1, completed: 0, failed: 0, total: 1 }
    },
    {
      name: 'active',
      queue: { items: [target] },
      progress: { items: { [target.imageId]: makeProgressState(target, 'generating') } },
      expected: { status: 'active', pending: 0, completed: 0, failed: 0, total: 1 }
    },
    {
      name: 'complete',
      queue: { items: [target] },
      progress: { items: { [target.imageId]: makeProgressState(target, 'completed') } },
      expected: { status: 'complete', pending: 0, completed: 1, failed: 0, total: 1 }
    },
    {
      name: 'blocked by another active batch',
      queue: { items: [target, other] },
      progress: { items: { [other.imageId]: makeProgressState(other, 'generating') } },
      expected: { status: 'blocked', pending: 1, completed: 0, failed: 0, total: 1 }
    },
    {
      name: 'blocked after retry exhaustion',
      queue: { items: [target] },
      progress: {
        items: {
          [target.imageId]: makeProgressState(target, 'failed', {
            attempts: 2,
            terminal: true
          })
        }
      },
      expected: { status: 'blocked', pending: 0, completed: 0, failed: 1, total: 1 }
    }
  ];

  for (const fixture of cases) {
    await t.test(fixture.name, async () => {
      const status = await makeService(fixture).getBatchStatus({
        projectId: PROJECT_ID,
        batchId: BATCH_ID
      });
      assert.deepEqual(
        {
          status: status.status,
          pending: status.pending,
          completed: status.completed,
          failed: status.failed,
          total: status.total
        },
        fixture.expected
      );
      assert.equal(status.projectId, PROJECT_ID);
      assert.equal(status.batchId, BATCH_ID);
    });
  }
});

test('getBatchStatus rejects malformed and missing batch identifiers', async () => {
  const service = makeService();
  await assert.rejects(
    service.getBatchStatus({ projectId: PROJECT_ID, batchId: '../escape' }),
    (error) => error instanceof GalleryRevisionServiceError
      && error.code === 'INVALID_REVISION_BATCH_ID'
  );
  await assert.rejects(
    service.getBatchStatus({ projectId: PROJECT_ID, batchId: BATCH_ID }),
    (error) => error instanceof GalleryRevisionServiceError
      && error.code === 'REVISION_BATCH_NOT_FOUND'
      && error.status === 404
  );
});
