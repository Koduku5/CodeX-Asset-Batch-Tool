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
const REFERENCE_IMAGE = `img-${'9'.repeat(64)}`;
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
  assetType = 'characters',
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
  assetType,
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
  supervisor = null,
  readQueueImpl = null,
  readProgressImpl = null,
  preparePromptRedraw = async () => ({
    submittedPrompt: 'prepared prompt', source: 'historical_prompt', diff: 'updated'
  }),
  settlePreparation = async () => {},
  retryPreparations = async () => ({ items: [] }),
  withCreationAdmission = async (_projectId, operation) => operation(),
  events = []
} = {}) => createGalleryRevisionService({
  galleryService: {
    getRevisionSources: async (request) => {
      events.push(['sources', request]);
      return typeof gallerySources === 'function'
        ? gallerySources(request)
        : gallerySources;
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
  supervisor,
  enqueueBatch,
  readQueue: async (paths) => {
    events.push(['queue', paths]);
    return readQueueImpl ? readQueueImpl(paths) : queue;
  },
  readProgress: async (paths) => {
    events.push(['progress', paths]);
    return readProgressImpl ? readProgressImpl(paths) : progress;
  },
  makeBatchId: () => BATCH_ID,
  preparePromptRedraw,
  settlePreparation,
  retryPreparations,
  withCreationAdmission
});

test('failed Prompt redraw preparation can be reset and scheduled without recreating the batch', async () => {
  const events = [];
  const failedItem = {
    batchId: BATCH_ID,
    imageId: CHILD_A,
    sourcePath: sources[0].sourcePath,
    basePrompt: sources[0].prompt,
    revisionInstruction: 'make it warmer',
    operation: 'prompt_redraw',
    promptRedraw: {
      sourcePromptSource: 'exact',
      referenceSnapshots: []
    },
    preparation: { status: 'preparing' }
  };
  const service = makeService({
    events,
    retryPreparations: async ({ batchId }) => {
      events.push(['retry', batchId]);
      return { items: [failedItem] };
    },
    preparePromptRedraw: async (input) => {
      events.push(['prepare', input.item.imageId]);
      return { submittedPrompt: 'prepared prompt', source: 'historical_prompt', diff: 'updated' };
    },
    settlePreparation: async (input) => events.push(['settle', input.imageId, Boolean(input.result)])
  });

  const result = await service.retryPreparation({ projectId: PROJECT_ID, batchId: BATCH_ID });
  assert.deepEqual(result, {
    version: 1, projectId: PROJECT_ID, batchId: BATCH_ID, restarted: 1
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events.filter(([kind]) => ['retry', 'prepare', 'settle'].includes(kind)), [
    ['retry', BATCH_ID], ['prepare', CHILD_A], ['settle', CHILD_A, true]
  ]);
});

test('safe-drain admission rejects new revision and derivation batches before project reads or writes', async () => {
  const events = [];
  const blocked = Object.assign(
    new Error('当前普通出图正在安全收尾，请在收尾完成后重试。'),
    { code: 'GALLERY_CREATION_DURING_SAFE_DRAIN' }
  );
  const service = makeService({
    events,
    withCreationAdmission: async (projectId) => {
      events.push(['admission', projectId]);
      throw blocked;
    },
    enqueueBatch: async () => {
      events.push(['enqueue']);
      throw new Error('must not enqueue');
    }
  });

  await assert.rejects(service.createBatch({
    projectId: PROJECT_ID,
    imageIds: [PARENT_A],
    instruction: 'keep the pose'
  }), (error) => error === blocked);
  await assert.rejects(service.createDerivation({
    projectId: PROJECT_ID,
    imageIds: [PARENT_A],
    presetId: 'character-turnaround'
  }), (error) => error === blocked);
  assert.deepEqual(events, [
    ['admission', PROJECT_ID],
    ['admission', PROJECT_ID]
  ]);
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
    concurrency: 3,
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

test('createBatch persists request-id idempotency and rejects changed immutable inputs', async () => {
  const requestId = 'd'.repeat(32);
  const batchId = `rev-batch-${requestId}`;
  let queueItems = [];
  let enqueueCalls = 0;
  const service = makeService({
    gallerySources: [sources[0]],
    readQueueImpl: async () => ({ items: queueItems }),
    enqueueBatch: async (input) => {
      enqueueCalls += 1;
      queueItems = input.requests.map((request) => ({
        ...request,
        batchId: input.batchId,
        imageId: CHILD_A
      }));
      return { batchId: input.batchId, items: queueItems };
    }
  });
  const input = {
    projectId: PROJECT_ID,
    imageIds: [PARENT_A],
    instruction: 'Make the rim light warmer.',
    requestId
  };

  const first = await service.createBatch(input);
  const replay = await service.createBatch(input);
  assert.equal(first.batchId, batchId);
  assert.deepEqual(replay, first);
  assert.equal(enqueueCalls, 1);
  assert.equal(queueItems.length, 1);

  await assert.rejects(
    service.createBatch({ ...input, instruction: 'Use cold moonlight instead.' }),
    (error) => error instanceof GalleryRevisionServiceError
      && error.code === 'REVISION_REQUEST_CONFLICT'
      && error.status === 409
  );
  assert.equal(enqueueCalls, 1);
  assert.equal(queueItems.length, 1);
});

test('durable request replay succeeds before a now-unavailable Gallery source is read', async () => {
  const requestId = '9'.repeat(32);
  let queueItems = [];
  let enqueueCalls = 0;
  let sourceReads = 0;
  const service = makeService({
    gallerySources: async () => {
      sourceReads += 1;
      if (sourceReads > 1) throw new Error('Gallery source temporarily unavailable');
      return [sources[0]];
    },
    readQueueImpl: async () => ({ items: queueItems }),
    enqueueBatch: async (input) => {
      enqueueCalls += 1;
      queueItems = input.requests.map((request) => ({
        ...request,
        batchId: input.batchId,
        imageId: CHILD_A
      }));
      return { batchId: input.batchId, items: queueItems };
    }
  });
  const input = {
    projectId: PROJECT_ID,
    imageIds: [PARENT_A],
    instruction: 'Keep the original identity.',
    requestId
  };

  const first = await service.createBatch(input);
  const replay = await service.createBatch(input);
  assert.deepEqual(replay, first);
  assert.equal(enqueueCalls, 1);
  assert.equal(sourceReads, 1);
});

test('createBatch replay accepts queue-canonicalized prompt whitespace', async () => {
  const requestId = 'a'.repeat(32);
  const batchId = `rev-batch-${requestId}`;
  let queueItems = [];
  let enqueueCalls = 0;
  const sourceWithWhitespace = {
    ...sources[0],
    prompt: '\n  keep identity  \n'
  };
  const service = makeService({
    gallerySources: [sourceWithWhitespace],
    readQueueImpl: async () => ({ items: queueItems }),
    enqueueBatch: async (input) => {
      enqueueCalls += 1;
      queueItems = input.requests.map((request) => ({
        ...request,
        basePrompt: request.basePrompt.trim(),
        batchId: input.batchId,
        imageId: CHILD_A
      }));
      return { batchId: input.batchId, items: queueItems };
    }
  });
  const input = {
    projectId: PROJECT_ID,
    imageIds: [PARENT_A],
    instruction: 'Keep the same identity.',
    requestId
  };

  const first = await service.createBatch(input);
  const replay = await service.createBatch(input);

  assert.equal(first.batchId, batchId);
  assert.deepEqual(replay, first);
  assert.deepEqual(replay.imageIds, [CHILD_A]);
  assert.equal(enqueueCalls, 1);
});

test('createBatch reuses a raced persistent batch after enqueue collision', async () => {
  const requestId = 'e'.repeat(32);
  const batchId = `rev-batch-${requestId}`;
  let queueItems = [];
  let enqueueCalls = 0;
  const service = makeService({
    gallerySources: [sources[0]],
    readQueueImpl: async () => ({ items: queueItems }),
    enqueueBatch: async (input) => {
      enqueueCalls += 1;
      queueItems = input.requests.map((request) => ({
        ...request,
        batchId: input.batchId,
        imageId: CHILD_A
      }));
      throw new Error('simulated batch collision after another writer committed');
    }
  });

  const receipt = await service.createBatch({
    projectId: PROJECT_ID,
    imageIds: [PARENT_A],
    instruction: 'Keep the same identity.',
    requestId
  });
  assert.equal(receipt.batchId, batchId);
  assert.deepEqual(receipt.imageIds, [CHILD_A]);
  assert.equal(enqueueCalls, 1);
  assert.equal(queueItems.length, 1);
});

test('prompt redraw replay ignores progressed preparation state and never prepares twice', async () => {
  const requestId = 'f'.repeat(32);
  const batchId = `rev-batch-${requestId}`;
  const queueItems = [{
    assetKey: sources[0].assetKey,
    assetId: sources[0].assetId,
    assetName: sources[0].assetName,
    assetType: sources[0].assetType,
    parentImageId: sources[0].imageId,
    sourcePath: sources[0].sourcePath,
    sourceSha256: sources[0].sha256,
    sourceSize: sources[0].size,
    projectRootIdentity: sources[0].rootIdentity,
    basePrompt: sources[0].prompt,
    revisionInstruction: 'Redraw without changing identity.',
    operation: 'prompt_redraw',
    promptRedraw: {
      sourceImageId: sources[0].imageId,
      sourcePromptSource: 'unavailable',
      referenceSnapshots: []
    },
    preparation: {
      status: 'ready',
      source: 'historical_prompt',
      promptFingerprint: '1'.repeat(64),
      diff: '',
      error: ''
    },
    effectivePrompt: 'prepared prompt',
    batchId,
    imageId: CHILD_A
  }];
  let prepareCalls = 0;
  let enqueueCalls = 0;
  const service = makeService({
    gallerySources: [sources[0]],
    readQueueImpl: async () => ({ items: queueItems }),
    enqueueBatch: async () => { enqueueCalls += 1; throw new Error('not called'); },
    preparePromptRedraw: async () => {
      prepareCalls += 1;
      return { submittedPrompt: 'not called', source: 'historical_prompt', diff: '' };
    }
  });

  const receipt = await service.createBatch({
    projectId: PROJECT_ID,
    imageIds: [PARENT_A],
    instruction: 'Redraw without changing identity.',
    mode: 'prompt_redraw',
    referenceIds: [],
    requestId
  });
  assert.equal(receipt.batchId, batchId);
  assert.deepEqual(receipt.imageIds, [CHILD_A]);
  assert.equal(enqueueCalls, 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(prepareCalls, 0);
});

test('Prompt redraw queues immutable supplementary snapshots while keeping the historical source out of ImageGen references', async () => {
  const reference = makeSource({
    imageId: REFERENCE_IMAGE,
    assetKey: 'characters:CHAR-0003',
    assetId: 'CHAR-0003',
    assetName: 'Reference',
    sourcePath: '输出/资产图/角色/CHAR-0003_Reference.png',
    prompt: 'reference prompt',
    sha256: 'a'.repeat(64),
    size: 70
  });
  let enqueueInput = null;
  const service = createGalleryRevisionService({
    galleryService: {
      getRevisionSources: async ({ imageIds }) => imageIds.map((imageId) => (
        imageId === PARENT_A ? sources[0] : imageId === REFERENCE_IMAGE ? reference : null
      ))
    },
    resolveProjectRoot: async () => ({ rootPath: PROJECT_ROOT }),
    materializeProjectRuntime: async () => {},
    identifyProjectRoot: async () => ({ projectRoot: PROJECT_ROOT, rootIdentity: ROOT_IDENTITY }),
    enqueueBatch: async (input) => {
      enqueueInput = input;
      return { batchId: BATCH_ID, items: [{ imageId: CHILD_A }] };
    },
    preparePromptRedraw: async () => ({
      submittedPrompt: 'SDK final redraw prompt', source: 'historical_prompt', diff: '测试差异'
    }),
    settlePreparation: async () => {},
    makeBatchId: () => BATCH_ID
  });

  const receipt = await service.createBatch({
    projectId: PROJECT_ID,
    imageIds: [PARENT_A],
    instruction: '重绘为雨夜版本，保持人物身份。',
    mode: 'prompt_redraw',
    referenceIds: [REFERENCE_IMAGE]
  });

  assert.deepEqual(receipt, {
    version: 2, projectId: PROJECT_ID, batchId: BATCH_ID,
    status: 'preparing', imageIds: [CHILD_A], concurrency: 3, mode: 'prompt_redraw'
  });
  assert.equal(enqueueInput.requests[0].operation, 'prompt_redraw');
  assert.deepEqual(enqueueInput.requests[0].promptRedraw, {
    sourceImageId: PARENT_A,
    sourcePromptSource: 'unavailable',
    referenceSnapshots: [{
      imageId: REFERENCE_IMAGE,
      sourcePath: reference.sourcePath,
      sha256: reference.sha256,
      size: reference.size
    }]
  });
});

test('Prompt redraw resolves uploaded batch references without treating them as gallery assets', async () => {
  const uploadedId = `img-${'e'.repeat(64)}`;
  const uploaded = {
    projectRoot: PROJECT_ROOT,
    rootIdentity: ROOT_IDENTITY,
    imageId: uploadedId,
    sourcePath: '.ka/state/image-revisions/references/blobs/ee/eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee.png',
    sha256: 'e'.repeat(64),
    size: 71,
    width: 1,
    height: 1
  };
  const galleryCalls = [];
  let enqueueInput = null;
  const service = createGalleryRevisionService({
    galleryService: {
      getRevisionSources: async ({ imageIds }) => {
        galleryCalls.push(imageIds);
        return imageIds.map(() => sources[0]);
      }
    },
    revisionReferenceStore: {
      findSources: async () => new Map([[uploadedId, uploaded]])
    },
    resolveProjectRoot: async () => ({ rootPath: PROJECT_ROOT }),
    materializeProjectRuntime: async () => {},
    identifyProjectRoot: async () => ({ projectRoot: PROJECT_ROOT, rootIdentity: ROOT_IDENTITY }),
    enqueueBatch: async (input) => {
      enqueueInput = input;
      return { batchId: BATCH_ID, items: [{ imageId: CHILD_A }] };
    },
    preparePromptRedraw: async () => ({
      submittedPrompt: 'SDK final redraw prompt', source: 'historical_prompt', diff: '测试差异'
    }),
    settlePreparation: async () => {},
    makeBatchId: () => BATCH_ID
  });

  const request = {
    projectId: PROJECT_ID,
    imageIds: [PARENT_A],
    instruction: '沿用上传图片的灯光氛围。',
    mode: 'prompt_redraw',
    referenceIds: [uploadedId]
  };
  uploaded.sha256 = SHA_A;
  await assert.rejects(service.createBatch(request), { code: 'INVALID_REVISION_REFERENCES' });
  uploaded.sha256 = 'e'.repeat(64);
  await service.createBatch(request);
  assert.deepEqual(galleryCalls, [[PARENT_A], [PARENT_A]]);
  assert.deepEqual(enqueueInput.requests[0].promptRedraw.referenceSnapshots, [{
    imageId: uploadedId,
    sourcePath: uploaded.sourcePath,
    sha256: uploaded.sha256,
    size: uploaded.size
  }]);
});

test('createDerivation binds every selected character source to one fixed turnaround batch', async () => {
  let enqueueInput = null;
  const service = makeService({
    enqueueBatch: async (input) => {
      enqueueInput = input;
      return {
        batchId: BATCH_ID,
        items: input.requests.map((request, index) => ({
          ...request,
          imageId: [CHILD_A, CHILD_B][index]
        }))
      };
    }
  });

  assert.deepEqual(service.listDerivationPresets({ projectId: PROJECT_ID }), {
    version: 1,
    presets: [{
      id: 'character-turnaround',
      version: 2,
      title: '角色三视图',
      assetType: 'characters',
      acceptedSourceAssetTypes: ['characters', 'external'],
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
  assert.equal(result.version, 2);
  assert.deepEqual(result.imageIds, [CHILD_A, CHILD_B]);
  assert.deepEqual(result.sourceImageIds, [PARENT_A, PARENT_B]);
  assert.deepEqual(result.targets.map(({ sourceImageId, imageId, purpose }) => ({
    sourceImageId, imageId, purpose
  })), [
    { sourceImageId: PARENT_A, imageId: CHILD_A, purpose: 'turnaround' },
    { sourceImageId: PARENT_B, imageId: CHILD_B, purpose: 'turnaround' }
  ]);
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
      revisionInstruction: '内置衍生预设：角色三视图 v2',
      presetSnapshot: { id: 'character-turnaround', version: 2, title: '角色三视图' }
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
      revisionInstruction: '内置衍生预设：角色三视图 v2',
      presetSnapshot: { id: 'character-turnaround', version: 2, title: '角色三视图' }
    }
  ]);
});

test('createDerivation reuses the same request id and rejects crossed parameters', async () => {
  const requestId = 'c'.repeat(32);
  const batchId = `rev-batch-${requestId}`;
  let queueItems = [];
  let enqueueCalls = 0;
  const selectedSources = [structuredClone(sources[0])];
  const service = makeService({
    gallerySources: selectedSources,
    readQueueImpl: async () => ({ items: queueItems }),
    enqueueBatch: async (input) => {
      enqueueCalls += 1;
      queueItems = input.requests.map((request, index) => ({
        ...request,
        operation: 'derivation',
        batchId: input.batchId,
        imageId: `img-${String(index + 5).repeat(64)}`
      }));
      return { batchId: input.batchId, items: queueItems };
    }
  });
  const input = {
    projectId: PROJECT_ID,
    imageIds: [PARENT_A],
    presetId: 'character-turnaround',
    requestId
  };
  const first = await service.createDerivation(input);
  const second = await service.createDerivation(input);
  assert.equal(first.batchId, batchId);
  assert.deepEqual(second, first);
  assert.equal(enqueueCalls, 1);
  selectedSources[0].sha256 = 'd'.repeat(64);
  assert.deepEqual(await service.createDerivation(input), first);
  await assert.rejects(
    service.createDerivation({ ...input, imageIds: [PARENT_B] }),
    (error) => error instanceof GalleryRevisionServiceError
      && error.code === 'DERIVATION_REQUEST_CONFLICT'
      && error.status === 409
  );
});

test('character turnaround accepts an unbound external image without inventing a source prompt', async () => {
  const externalAssetId = `external-${'e'.repeat(32)}`;
  const external = makeSource({
    imageId: PARENT_A,
    assetKey: `external:${externalAssetId}`,
    assetId: externalAssetId,
    assetName: '用户导入图',
    assetType: 'external',
    sourcePath: `输出/资产图/外部资产/${externalAssetId}.png`,
    prompt: null,
    sha256: SHA_A,
    size: SOURCE_SIZE_A
  });
  let enqueueInput = null;
  const service = makeService({
    gallerySources: [external],
    enqueueBatch: async (input) => {
      enqueueInput = input;
      return { batchId: BATCH_ID, items: [{ ...input.requests[0], imageId: CHILD_A }] };
    }
  });
  await service.createDerivation({
    projectId: PROJECT_ID,
    imageIds: [PARENT_A],
    presetId: 'character-turnaround'
  });
  assert.deepEqual(enqueueInput.requests[0], {
    assetKey: `external:${externalAssetId}`,
    assetId: externalAssetId,
    assetName: '用户导入图',
    assetType: 'external',
    parentImageId: PARENT_A,
    sourcePath: `输出/资产图/外部资产/${externalAssetId}.png`,
    sourceSha256: SHA_A,
    sourceSize: SOURCE_SIZE_A,
    projectRootIdentity: ROOT_IDENTITY,
    basePrompt: '',
    revisionInstruction: '内置衍生预设：角色三视图 v2',
    presetSnapshot: { id: 'character-turnaround', version: 2, title: '角色三视图' }
  });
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

test('createDerivation rejects unsupported asset types before enqueue', async () => {
  let enqueueCount = 0;
  const unsupported = [
    { source: { ...sources[0], assetType: 'props' }, code: 'DERIVATION_ASSET_UNSUPPORTED' }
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

test('createBatch rejects empty, duplicate, malformed, and cross-project selections before enqueue', async () => {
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

test('fallback batch status reuses one queue snapshot for recovery and status projection', async () => {
  const events = [];
  await makeService({ events, queue: { items: [makeQueueItem()] } }).getBatchStatus({
    projectId: PROJECT_ID,
    batchId: BATCH_ID
  });
  assert.equal(events.filter(([kind]) => kind === 'root').length, 1);
  assert.equal(events.filter(([kind]) => kind === 'queue').length, 1);
  assert.equal(events.filter(([kind]) => kind === 'progress').length, 1);
});

test('supervisor status polling does not duplicate queue reads for non-preparing batches', async () => {
  const events = [];
  const status = {
    projectId: PROJECT_ID,
    batchId: BATCH_ID,
    status: 'queued',
    updatedAt: '2026-08-20T01:00:00.000Z',
    pending: 1,
    active: 0,
    completed: 0,
    failed: 0,
    total: 1
  };
  const supervisor = {
    listBatches: async () => ({ version: 1, projectId: PROJECT_ID, batches: [status] }),
    getBatch: async () => status,
    requestRedispatch: async () => status
  };
  const service = makeService({ events, supervisor });
  await service.listBatchStatuses({ projectId: PROJECT_ID });
  await service.getBatchStatus({ projectId: PROJECT_ID, batchId: BATCH_ID });
  assert.equal(events.filter(([kind]) => kind === 'root').length, 0);
  assert.equal(events.filter(([kind]) => kind === 'queue').length, 0);
  assert.equal(events.filter(([kind]) => kind === 'progress').length, 0);
});

test('preparing recovery coalesces concurrent and unchanged supervisor polls', async () => {
  const events = [];
  const preparingItem = {
    batchId: BATCH_ID,
    imageId: CHILD_A,
    inputFingerprint: FINGERPRINT_A,
    projectRootIdentity: ROOT_IDENTITY,
    sourcePath: sources[0].sourcePath,
    basePrompt: sources[0].prompt,
    revisionInstruction: 'make it warmer',
    operation: 'prompt_redraw',
    promptRedraw: {
      sourcePromptSource: 'exact',
      referenceSnapshots: []
    },
    preparation: { status: 'preparing' }
  };
  let status = {
    projectId: PROJECT_ID,
    batchId: BATCH_ID,
    status: 'preparing',
    updatedAt: '2026-08-20T01:00:00.000Z',
    pending: 1,
    active: 0,
    completed: 0,
    failed: 0,
    total: 1
  };
  const supervisor = {
    listBatches: async () => ({ version: 1, projectId: PROJECT_ID, batches: [status] }),
    getBatch: async () => status,
    requestRedispatch: async () => status
  };
  let releaseQueueRead;
  const queueReadGate = new Promise((resolve) => { releaseQueueRead = resolve; });
  let queueReads = 0;
  let releasePreparation;
  const preparationGate = new Promise((resolve) => { releasePreparation = resolve; });
  const service = makeService({
    events,
    supervisor,
    readQueueImpl: async () => {
      queueReads += 1;
      if (queueReads === 1) await queueReadGate;
      return { items: [preparingItem] };
    },
    preparePromptRedraw: async () => {
      events.push(['prepare', CHILD_A]);
      await preparationGate;
      return { submittedPrompt: 'prepared prompt', source: 'historical_prompt', diff: 'updated' };
    },
    settlePreparation: async (input) => events.push([
      'settle',
      input.imageId,
      input.expectedProjectRootIdentity,
      input.expectedInputFingerprint
    ])
  });

  const firstPoll = service.listBatchStatuses({ projectId: PROJECT_ID });
  const secondPoll = service.listBatchStatuses({ projectId: PROJECT_ID });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(queueReads, 1);
  releaseQueueRead();
  await Promise.all([firstPoll, secondPoll]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(events.filter(([kind]) => kind === 'prepare').length, 1);

  await service.listBatchStatuses({ projectId: PROJECT_ID });
  assert.equal(queueReads, 1);

  status = { ...status, updatedAt: '2026-08-20T01:00:01.000Z' };
  await service.listBatchStatuses({ projectId: PROJECT_ID });
  assert.equal(queueReads, 2);
  assert.equal(events.filter(([kind]) => kind === 'prepare').length, 1);

  releasePreparation();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events.filter(([kind]) => kind === 'settle'), [[
    'settle', CHILD_A, ROOT_IDENTITY, FINGERPRINT_A
  ]]);
});
