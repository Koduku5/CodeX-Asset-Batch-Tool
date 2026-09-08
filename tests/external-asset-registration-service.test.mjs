import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { screenplayPipelinePaths } from '../src/server/screenplay-pipeline/contracts.mjs';
import { readPipelineLock } from '../engine/scripts/lib/pipeline_runtime.mjs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import { transactionalCommitJson } from '../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs';
import { screenplayStoragePaths } from '../engine/scripts/lib/project-storage-layout.mjs';
import { normalizeExternalRegistrationToFormalAssets } from '../engine/scripts/lib/formal-assets-contract.mjs';
import {
  createExternalAssetRegistrationService,
  ExternalAssetRegistrationServiceError
} from '../src/server/external-asset-registration-service.mjs';
import { ensureCurrentProjectLayoutV4 } from '../src/server/project-storage/current-project-layout.mjs';

const fixedNow = new Date('2026-08-13T01:02:03.000Z');
const registration = Object.freeze({
  version: 1,
  source: 'external-workbook',
  filename: '导演修改版.xlsx',
  sha256: 'a'.repeat(64),
  registeredAt: fixedNow.toISOString(),
  assetCount: 1,
  assets: {
    '角色': [{ assetId: 'CHAR-001-EP1', assetName: '林舟', productionNotes: '设定', rowNumber: 2 }],
    '生物': [],
    '群演': [],
    '场景': [],
    '道具': []
  }
});

const writeJson = (target, value) => writeFile(target, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
const readJson = async (target) => JSON.parse(await readFile(target, 'utf8'));
const exists = (target) => readFile(target).then(() => true, (error) => {
  if (error?.code === 'ENOENT') return false;
  throw error;
});

const makeFixture = async (context) => {
  const createdRoot = await mkdtemp(join(tmpdir(), 'ka-external-registration-'));
  context.after(() => rm(createdRoot, { recursive: true, force: true }));
  await ensureCurrentProjectLayoutV4(createdRoot);
  const projectRoot = await realpath(createdRoot);
  const declaredCacheRoot = join(projectRoot, 'cache', 'screenplay');
  const cacheRoot = await realpath(declaredCacheRoot);
  const storage = screenplayStoragePaths(cacheRoot);
  return {
    projectRoot,
    cacheRoot,
    presetPath: storage.builtinPromptPreset,
    routingPath: storage.promptBranchMatches,
    registrationPath: storage.externalAssetRegistration,
    identityPath: storage.externalAssetIdentity,
    formalAssetsPath: storage.formalAssets,
    queuePath: storage.imageQueue
  };
};

const createService = (fixture, dependencies = {}) => createExternalAssetRegistrationService({
  resolveProjectRoot: async () => fixture.projectRoot,
  materializeProjectRuntime: async () => undefined,
  now: () => fixedNow,
  parseWorkbook: async () => registration,
  ...dependencies
});

const upload = () => Readable.from([Buffer.from('xlsx-fixture')]);
const storedRegistration = (value = registration) => ({
  version: value.version,
  source: value.source,
  filename: value.filename,
  sha256: value.sha256,
  registeredAt: value.registeredAt,
  assetCount: value.assetCount
});

test('external asset import is rejected when Gallery already contains an image', async (context) => {
  const fixture = await makeFixture(context);
  const previousQueue = { version: 4, items: [], sentinel: 'unchanged' };
  const receiptDirectory = join(fixture.projectRoot, '.ka', 'state', 'gallery', 'receipts');
  await mkdir(receiptDirectory, { recursive: true });
  await Promise.all([
    writeJson(fixture.queuePath, previousQueue),
    writeJson(join(receiptDirectory, `img-${'c'.repeat(64)}.json`), { kind: 'gallery-image-receipt' })
  ]);

  const service = createService(fixture);
  await assert.rejects(
    service.registerWorkbook({ projectId: 'project-1', filename: '资产表.xlsx', stream: upload() }),
    (error) => error instanceof ExternalAssetRegistrationServiceError
      && error.code === 'EXTERNAL_ASSET_IMPORT_GALLERY_NOT_EMPTY'
      && error.status === 409
      && error.message === '图库已有图片，不能导入外部资产表；请新建项目'
  );

  assert.deepEqual(await readJson(fixture.queuePath), previousQueue);
  assert.equal(await exists(fixture.registrationPath), false);
});

test('external asset replacement ignores historical generation facts after Gallery and recycle bin are empty', async (context) => {
  const fixture = await makeFixture(context);
  const storage = screenplayStoragePaths(fixture.cacheRoot);
  const purgeDirectory = join(fixture.projectRoot, '.ka', 'state', 'gallery', 'trash-purges');
  const revisionDirectory = join(fixture.projectRoot, '.ka', 'state', 'image-revisions');
  await Promise.all([
    mkdir(purgeDirectory, { recursive: true }),
    mkdir(revisionDirectory, { recursive: true })
  ]);
  await Promise.all([
    writeJson(storage.imageGenerationStarted, {
      version: 1, kind: 'image-generation-started',
      startedAt: '2026-09-01T01:02:03.000Z', lane: 'generation', backend: 'builtin'
    }),
    writeJson(storage.imageProgress, {
      version: 3,
      items: { '角色:CHAR-001': { backend: 'api', status: 'completed', attempts: 1 } }
    }),
    writeJson(join(revisionDirectory, 'progress.json'), {
      version: 2, kind: 'image-revision-progress', updatedAt: '2026-09-01T01:02:03.000Z',
      items: { 'img-old-failure': { status: 'failed', attempts: 1 } }
    }),
    writeJson(join(purgeDirectory, 'delete-0001.json'), {
      version: 1, kind: 'gallery-trash-purge', purgedImageIds: [`img-${'d'.repeat(64)}`]
    })
  ]);

  const service = createService(fixture);
  await service.registerWorkbook({
    projectId: 'project-1', filename: '资产表.xlsx', stream: upload()
  });

  assert.deepEqual(await readJson(fixture.registrationPath), storedRegistration());
  assert.deepEqual(
    await readJson(fixture.formalAssetsPath),
    normalizeExternalRegistrationToFormalAssets(registration)
  );
});

test('external asset registration only replaces current formal assets and its route marker', async (context) => {
  const fixture = await makeFixture(context);
  const previousQueue = {
    version: 4,
    items: [{ assetId: 'OLD-001' }],
    customState: { retained: true },
    validationReceipt: { stale: true },
    emptyDelivery: true,
    conditionMatching: { stale: true },
    apiPromptBatch: {
      version: 2,
      confirmedAt: '2026-08-31T00:00:00.000Z',
      bySheet: { 角色: '角色模板', 生物: '', 群演: '', 场景: '', 道具: '' }
    },
    builtinPromptBatch: { stale: true }
  };
  await Promise.all([
    writeJson(fixture.presetPath, { value: 'before-preset' }),
    writeJson(fixture.routingPath, { value: 'before-routing' }),
    writeJson(fixture.queuePath, previousQueue)
  ]);
  assert.deepEqual(await readJson(fixture.presetPath), { value: 'before-preset' });
  assert.deepEqual(await readJson(fixture.routingPath), { value: 'before-routing' });
  assert.deepEqual(await readJson(fixture.queuePath), previousQueue);

  const observed = [];
  const service = createService(fixture, {
    transactionalCommit: async (cacheRoot, kind, values, options) => {
      observed.push({ cacheRoot, kind, values, operations: options.operations });
      return transactionalCommitJson(cacheRoot, kind, values, options);
    }
  });
  const result = await service.registerWorkbook({
    projectId: 'project-1', filename: '导演修改版.xlsx', stream: upload()
  });

  assert.deepEqual(result, {
    projectId: 'project-1',
    registration: {
      filename: registration.filename,
      sha256: registration.sha256,
      registeredAt: registration.registeredAt,
      assetCount: registration.assetCount
    }
  });
  assert.equal(observed.length, 1);
  assert.equal(observed[0].cacheRoot, fixture.cacheRoot);
  assert.equal(observed[0].kind, 'external_asset_registration');
  assert.ok(observed[0].values instanceof Map);
  assert.equal(observed[0].values.size, 0);
  assert.deepEqual(observed[0].operations.map(({ action, target }) => ({ action, target })), [
    { action: 'write-json', target: fixture.formalAssetsPath },
    { action: 'write-json', target: fixture.registrationPath },
    { action: 'write-json', target: fixture.identityPath }
  ]);
  assert.deepEqual(await readJson(fixture.presetPath), { value: 'before-preset' });
  assert.deepEqual(await readJson(fixture.routingPath), { value: 'before-routing' });
  assert.deepEqual(await readJson(fixture.queuePath), previousQueue);
  assert.deepEqual(await readJson(fixture.registrationPath), storedRegistration());
  assert.deepEqual(
    await readJson(fixture.formalAssetsPath),
    normalizeExternalRegistrationToFormalAssets(registration)
  );
});

test('external asset registration leaves a finalized queue byte-for-byte unchanged', async (context) => {
  const fixture = await makeFixture(context);
  const previousQueue = {
    version: 5,
    items: [{
      key: '角色:CHAR-001-EP1',
      assetId: 'CHAR-001-EP1',
      builtinRequest: { version: 1, prompt: '旧最终 Prompt' }
    }],
    activeScope: { version: 1, enabledSheets: ['角色'], itemKeys: ['角色:CHAR-001-EP1'] },
    operation: 'reference_redraw',
    referenceRedraw: { version: 1, batchId: 'old-batch' },
    conditionMatching: { stale: true },
    builtinPromptBatch: { stale: true },
    customState: { retained: true }
  };
  await writeJson(fixture.queuePath, previousQueue);

  const service = createService(fixture);
  await service.registerWorkbook({
    projectId: 'project-1', filename: '导演修改版.xlsx', stream: upload()
  });

  assert.deepEqual(await readJson(fixture.queuePath), previousQueue);
});

test('artifact-tool runtime failures are exposed as a typed 503 without changing registration state', async (context) => {
  const fixture = await makeFixture(context);
  const before = { version: 4, items: [], sentinel: 'unchanged' };
  await writeJson(fixture.queuePath, before);
  const unavailable = Object.assign(new Error('missing artifact-tool'), {
    code: 'ARTIFACT_TOOL_UNAVAILABLE'
  });
  const service = createService(fixture, { parseWorkbook: async () => { throw unavailable; } });

  await assert.rejects(
    service.registerWorkbook({ projectId: 'project-1', filename: '导演修改版.xlsx', stream: upload() }),
    (error) => error instanceof ExternalAssetRegistrationServiceError
      && error.code === 'EXTERNAL_ASSET_RUNTIME_UNAVAILABLE'
      && error.status === 503
  );
  assert.deepEqual(await readJson(fixture.queuePath), before);
  assert.equal(await exists(fixture.registrationPath), false);
  assert.equal(await exists(fixture.formalAssetsPath), false);
});

test('an internal current-formal project cannot be switched to the external Excel route', async (context) => {
  const fixture = await makeFixture(context);
  const internal = normalizeExternalRegistrationToFormalAssets(registration);
  await writeJson(fixture.formalAssetsPath, internal);
  const service = createService(fixture);

  await assert.rejects(
    service.registerWorkbook({ projectId: 'project-1', filename: '导演修改版.xlsx', stream: upload() }),
    (error) => error instanceof ExternalAssetRegistrationServiceError
      && error.code === 'EXTERNAL_ASSET_ROUTE_MISMATCH'
      && error.status === 409
  );
  assert.deepEqual(await readJson(fixture.formalAssetsPath), internal);
  assert.equal(await exists(fixture.registrationPath), false);
});

test('registration does not inspect an unrelated malformed queue', async (context) => {
  const fixture = await makeFixture(context);
  await writeFile(fixture.queuePath, '{malformed', 'utf8');
  const service = createService(fixture);

  await service.registerWorkbook({
    projectId: 'project-1', filename: '导演修改版.xlsx', stream: upload()
  });
  assert.equal(await readFile(fixture.queuePath, 'utf8'), '{malformed');
  assert.deepEqual(await readJson(fixture.registrationPath), storedRegistration());
});

test('workbook parser failure leaves all registration targets untouched', async (context) => {
  const fixture = await makeFixture(context);
  const before = { version: 4, items: [], sentinel: 'unchanged' };
  await Promise.all([
    writeJson(fixture.presetPath, { sentinel: 'preset' }),
    writeJson(fixture.routingPath, { sentinel: 'routing' }),
    writeJson(fixture.queuePath, before)
  ]);
  let recoveryCalls = 0;
  let transactionCalls = 0;
  const parseError = Object.assign(new Error('工作簿无效'), {
    code: 'EXTERNAL_ASSET_WORKBOOK_INVALID', status: 422, errors: [{ rowNumber: 2 }]
  });
  const service = createService(fixture, {
    parseWorkbook: async () => { throw parseError; },
    recoverTransaction: async () => { recoveryCalls += 1; },
    transactionalCommit: async () => { transactionCalls += 1; }
  });

  await assert.rejects(
    service.registerWorkbook({ projectId: 'project-1', filename: 'invalid.xlsx', stream: upload() }),
    (error) => error instanceof ExternalAssetRegistrationServiceError
      && error.code === 'EXTERNAL_ASSET_WORKBOOK_INVALID'
      && error.status === 422
  );
  assert.equal(recoveryCalls, 0);
  assert.equal(transactionCalls, 0);
  assert.deepEqual(await readJson(fixture.presetPath), { sentinel: 'preset' });
  assert.deepEqual(await readJson(fixture.routingPath), { sentinel: 'routing' });
  assert.deepEqual(await readJson(fixture.queuePath), before);
});

test('registration recovers a pending transaction before reading formal state', async (context) => {
  const fixture = await makeFixture(context);
  let recovered = false;
  const service = createService(fixture, {
    recoverTransaction: async (cacheRoot) => {
      assert.equal(cacheRoot, fixture.cacheRoot);
      recovered = true;
    },
    transactionalCommit: async (cacheRoot, kind, values, options) => {
      assert.equal(recovered, true);
      if (kind === 'external_asset_registration') {
        assert.equal(options.operations.length, 3);
      }
      return transactionalCommitJson(cacheRoot, kind, values, options);
    }
  });

  await service.registerWorkbook({ projectId: 'project-1', filename: 'valid.xlsx', stream: upload() });
  assert.equal(recovered, true);
});

test('transaction failure rolls back every target and never returns registration success', async (context) => {
  const fixture = await makeFixture(context);
  const beforeQueue = { version: 4, items: [{ assetId: 'OLD-001' }], sentinel: 'old-queue' };
  await Promise.all([
    writeJson(fixture.presetPath, { sentinel: 'old-preset' }),
    writeJson(fixture.routingPath, { sentinel: 'old-routing' }),
    writeJson(fixture.queuePath, beforeQueue)
  ]);
  const service = createService(fixture, {
    transactionalCommit: (cacheRoot, kind, values, options) => transactionalCommitJson(
      cacheRoot,
      kind,
      values,
      {
        ...options,
        onEvent: (event, { index }) => {
          if (event === 'target-applied' && index === 0) throw new Error('injected transaction failure');
        }
      }
    )
  });

  let returned = false;
  await assert.rejects(
    service.registerWorkbook({ projectId: 'project-1', filename: 'valid.xlsx', stream: upload() })
      .then((value) => { returned = true; return value; }),
    (error) => error instanceof ExternalAssetRegistrationServiceError
      && error.code === 'ASSET_REGISTRATION_TRANSACTION_FAILED'
      && error.status === 503
      && !error.message.includes(fixture.projectRoot)
  );
  assert.equal(returned, false);
  assert.deepEqual(await readJson(fixture.presetPath), { sentinel: 'old-preset' });
  assert.deepEqual(await readJson(fixture.routingPath), { sentinel: 'old-routing' });
  assert.deepEqual(await readJson(fixture.queuePath), beforeQueue);
  assert.equal(await exists(fixture.formalAssetsPath), false);
});

test('registration refuses to overwrite formal assets changed after its read snapshot', async (context) => {
  const fixture = await makeFixture(context);
  const beforeRegistration = storedRegistration({
    ...registration,
    filename: 'previous.xlsx',
    sha256: 'b'.repeat(64)
  });
  const beforeFormal = normalizeExternalRegistrationToFormalAssets({
    ...registration,
    filename: beforeRegistration.filename,
    sha256: beforeRegistration.sha256
  });
  const concurrentFormal = normalizeExternalRegistrationToFormalAssets({
    ...registration,
    assets: {
      ...registration.assets,
      '角色': [{
        assetId: 'CHAR-002-EP1', assetName: '并发角色', productionNotes: '并发设定', rowNumber: 2
      }]
    }
  });
  await Promise.all([
    writeJson(fixture.formalAssetsPath, beforeFormal),
    writeJson(fixture.registrationPath, beforeRegistration)
  ]);
  const service = createService(fixture, {
    transactionalCommit: async (cacheRoot, kind, values, options) => {
      await writeJson(fixture.formalAssetsPath, concurrentFormal);
      return transactionalCommitJson(cacheRoot, kind, values, options);
    }
  });

  await assert.rejects(
    service.registerWorkbook({ projectId: 'project-1', filename: 'valid.xlsx', stream: upload() }),
    (error) => error instanceof ExternalAssetRegistrationServiceError
      && error.code === 'ASSET_REGISTRATION_TRANSACTION_FAILED'
      && error.status === 409
  );
  assert.deepEqual(await readJson(fixture.formalAssetsPath), concurrentFormal);
  assert.deepEqual(await readJson(fixture.registrationPath), beforeRegistration);
});


const writePublicationState = async (fixture, state) => {
  const directory = join(fixture.cacheRoot, 'production-workbench');
  await mkdir(directory, { recursive: true });
  const value = { version: 1, lock: { state } };
  await writeJson(join(directory, 'current.json'), {
    ...value, hash: createHash('sha256').update(JSON.stringify(value)).digest('hex')
  });
};

test('registration refuses publishing or failed publication before consuming the upload', async (context) => {
  const fixture = await makeFixture(context);
  const never = () => { throw new Error('must not read upload or materialize during publication'); };
  const service = createService(fixture, { materializeProjectRuntime: never, parseWorkbook: never });
  for (const state of ['publishing', 'failed']) {
    await writePublicationState(fixture, state);
    await assert.rejects(service.registerWorkbook({projectId:'project-1', filename:'valid.xlsx',
      stream:{[Symbol.asyncIterator]:never}}), {code:'PRODUCTION_PUBLICATION_PENDING',status:409});
    assert.equal(await exists(fixture.formalAssetsPath), false);
  }
});

test('registration rechecks publication under the owner lock after parsing', async (context) => {
  const fixture = await makeFixture(context);
  const service = createService(fixture, {
    parseWorkbook: async () => { await writePublicationState(fixture, 'publishing'); return registration; },
    transactionalCommit: () => { throw new Error('must not commit during publication'); }
  });
  await assert.rejects(service.registerWorkbook({projectId:'project-1',filename:'valid.xlsx',stream:upload()}),
    {code:'PRODUCTION_PUBLICATION_PENDING',status:409});
  assert.equal(await exists(fixture.formalAssetsPath), false);
  assert.equal(await exists(fixture.registrationPath), false);
  assert.equal(await readPipelineLock(screenplayPipelinePaths(fixture.projectRoot).identityReviewOwnerLock), null);
});

test('registration holds the shared review owner throughout its formal publication transaction', async (context) => {
  const fixture = await makeFixture(context);
  const lockPath = screenplayPipelinePaths(fixture.projectRoot).identityReviewOwnerLock;
  let ownerObserved = false;
  const service = createService(fixture, {transactionalCommit: async (...args) => {
    const owner = await readPipelineLock(lockPath);
    assert.equal(owner.kind, 'screenplay_identity_review_owner');
    assert.equal(owner.operationId, `external-import:${registration.sha256}`);
    ownerObserved = true;
    return transactionalCommitJson(...args);
  }});
  await service.registerWorkbook({projectId:'project-1',filename:'valid.xlsx',stream:upload()});
  assert.equal(ownerObserved,true);
  assert.equal(await readPipelineLock(lockPath),null);
});
