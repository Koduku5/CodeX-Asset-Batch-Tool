import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  MANAGED_THREAD_LIFECYCLE_STATES,
  MANAGED_THREAD_LOCATOR_INDEX_FILENAME,
  ManagedThreadLocatorIndexError,
  createManagedThreadLocatorIndex
} from '../src/server/codex-app-server/managed-thread-locator-index.mjs';

const timestamps = [
  '2026-08-28T01:00:00.000Z',
  '2026-08-28T01:00:01.000Z',
  '2026-08-28T01:00:02.000Z',
  '2026-08-28T01:00:03.000Z',
  '2026-08-28T01:00:04.000Z',
  '2026-08-28T01:00:05.000Z',
  '2026-08-28T01:00:06.000Z',
  '2026-08-28T01:00:07.000Z'
];

const makeClock = () => {
  let index = 0;
  return () => new Date(timestamps[index++]);
};

const binding = (overrides = {}) => ({
  threadId: 'thread-managed-001',
  projectId: 'project-a',
  projectRootIdentity: 'project-root-identity-a',
  lane: 'generation',
  executionId: 'execution-a',
  claimId: 'claim-a',
  turnId: null,
  itemId: null,
  ...overrides
});

const makeFixture = async (context, options = {}) => {
  const applicationStateRoot = await mkdtemp(path.join(os.tmpdir(), 'ka-managed-thread-index-'));
  context.after(() => rm(applicationStateRoot, { recursive: true, force: true }));
  const index = createManagedThreadLocatorIndex({
    applicationStateRoot,
    now: options.now ?? makeClock()
  });
  return { applicationStateRoot, index };
};

test('missing global index is an empty non-authoritative locator collection', async (context) => {
  const { applicationStateRoot, index } = await makeFixture(context);

  assert.equal(index.target, path.join(
    applicationStateRoot,
    MANAGED_THREAD_LOCATOR_INDEX_FILENAME
  ));
  assert.deepEqual(await index.listLocators(), []);
  assert.equal(await index.readLocator('thread-missing'), null);
  await assert.rejects(readFile(index.target, 'utf8'), (error) => error?.code === 'ENOENT');
});

test('binding is idempotent, invocation identity advances once, and restart reloads it', async (context) => {
  const { applicationStateRoot, index } = await makeFixture(context);
  const created = await index.bindLocator(binding());
  assert.deepEqual(created, {
    ...binding(),
    lifecycleState: 'active',
    createdAt: timestamps[0],
    archivedDetectedAt: null,
    deletedDetectedAt: null,
    restoredAt: null,
    updatedAt: timestamps[0]
  });

  const idempotent = await index.bindLocator(binding());
  assert.deepEqual(idempotent, created);
  assert.equal(idempotent.updatedAt, timestamps[0]);

  const turnBound = await index.bindLocator(binding({ turnId: 'turn-a' }));
  assert.equal(turnBound.turnId, 'turn-a');
  assert.equal(turnBound.itemId, null);
  assert.equal(turnBound.updatedAt, timestamps[1]);
  const itemBound = await index.bindLocator(binding({ turnId: 'turn-a', itemId: 'item-a' }));
  assert.equal(itemBound.itemId, 'item-a');
  assert.equal(itemBound.updatedAt, timestamps[2]);

  const restarted = createManagedThreadLocatorIndex({
    applicationStateRoot,
    now: () => new Date(timestamps[3])
  });
  assert.deepEqual(await restarted.readLocator(binding().threadId), itemBound);
  const document = JSON.parse(await readFile(index.target, 'utf8'));
  assert.equal(document.version, 1);
  assert.equal(document.entries.length, 1);
  assert.equal(document.entries[0].threadId, binding().threadId);
});

test('thread identity cannot be silently rebound after its project claim or invocation is fixed', async (context) => {
  const { index } = await makeFixture(context);
  await index.bindLocator(binding({ turnId: 'turn-a', itemId: 'item-a' }));

  for (const conflict of [
    { projectId: 'project-b' },
    { projectRootIdentity: 'different-root' },
    { lane: 'gallery-revision' },
    { executionId: 'execution-b' },
    { claimId: 'claim-b' },
    { turnId: 'turn-b', itemId: 'item-a' },
    { turnId: 'turn-a', itemId: 'item-b' }
  ]) {
    await assert.rejects(
      index.bindLocator(binding({ turnId: 'turn-a', itemId: 'item-a', ...conflict })),
      (error) => error instanceof ManagedThreadLocatorIndexError
        && error.code === 'MANAGED_THREAD_LOCATOR_IDENTITY_CONFLICT',
      JSON.stringify(conflict)
    );
  }
  assert.deepEqual((await index.listLocators()).map((entry) => entry.threadId), [
    'thread-managed-001'
  ]);
});

test('legal lifecycle evolution records detection and restoration times without changing creation time', async (context) => {
  const { index } = await makeFixture(context);
  await index.bindLocator(binding());

  const externallyArchived = await index.updateLocatorLifecycle(
    binding().threadId,
    'externally_archived'
  );
  assert.equal(externallyArchived.createdAt, timestamps[0]);
  assert.equal(externallyArchived.archivedDetectedAt, timestamps[1]);
  assert.equal(externallyArchived.updatedAt, timestamps[1]);
  const idempotent = await index.updateLocatorLifecycle(
    binding().threadId,
    'externally_archived'
  );
  assert.equal(idempotent.updatedAt, timestamps[1]);

  const restoring = await index.updateLocatorLifecycle(binding().threadId, 'restoring');
  assert.equal(restoring.updatedAt, timestamps[2]);
  assert.equal(restoring.restoredAt, null);
  const active = await index.updateLocatorLifecycle(binding().threadId, 'active');
  assert.equal(active.restoredAt, timestamps[3]);
  assert.equal(active.updatedAt, timestamps[3]);

  const deleted = await index.updateLocatorLifecycle(binding().threadId, 'externally_deleted');
  assert.equal(deleted.deletedDetectedAt, timestamps[4]);
  assert.equal(deleted.updatedAt, timestamps[4]);
  await index.updateLocatorLifecycle(binding().threadId, 'draining');
  await index.updateLocatorLifecycle(binding().threadId, 'completed');
  const archived = await index.updateLocatorLifecycle(binding().threadId, 'archived');
  assert.equal(archived.lifecycleState, 'archived');
  assert.equal(archived.updatedAt, timestamps[7]);
  assert.equal(archived.createdAt, timestamps[0]);
});

test('invalid lifecycle input and illegal transitions fail closed without changing the index', async (context) => {
  const { index } = await makeFixture(context);
  const created = await index.bindLocator(binding());

  await assert.rejects(
    index.updateLocatorLifecycle(binding().threadId, 'unknown'),
    (error) => error instanceof ManagedThreadLocatorIndexError
      && error.code === 'MANAGED_THREAD_LIFECYCLE_INVALID'
  );
  await assert.rejects(
    index.updateLocatorLifecycle(binding().threadId, 'archived'),
    (error) => error instanceof ManagedThreadLocatorIndexError
      && error.code === 'MANAGED_THREAD_LIFECYCLE_CONFLICT'
  );
  await assert.rejects(
    index.updateLocatorLifecycle('thread-missing', 'draining'),
    (error) => error instanceof ManagedThreadLocatorIndexError
      && error.code === 'MANAGED_THREAD_LOCATOR_NOT_FOUND'
  );
  await assert.rejects(
    index.bindLocator(binding({ turnId: null, itemId: 'item-without-turn' })),
    (error) => error instanceof ManagedThreadLocatorIndexError
      && error.code === 'MANAGED_THREAD_LOCATOR_INPUT_INVALID'
  );
  assert.deepEqual(await index.readLocator(binding().threadId), created);
  assert.deepEqual(MANAGED_THREAD_LIFECYCLE_STATES, [
    'active', 'externally_archived', 'restoring', 'externally_deleted',
    'draining', 'completed', 'archived'
  ]);
});

test('corrupt JSON, unknown versions, unknown states, and duplicate thread ids fail closed', async (context) => {
  const { applicationStateRoot, index } = await makeFixture(context);
  const assertInvalid = async (value) => {
    await writeFile(
      index.target,
      typeof value === 'string' ? value : `${JSON.stringify(value)}\n`,
      'utf8'
    );
    const restarted = createManagedThreadLocatorIndex({ applicationStateRoot });
    await assert.rejects(
      restarted.listLocators(),
      (error) => error instanceof ManagedThreadLocatorIndexError
        && error.code === 'MANAGED_THREAD_INDEX_INVALID'
    );
  };

  await assertInvalid('{not-json');
  await assertInvalid({ version: 2, entries: [] });
  const validEntry = {
    ...binding(),
    lifecycleState: 'active',
    createdAt: timestamps[0],
    archivedDetectedAt: null,
    deletedDetectedAt: null,
    restoredAt: null,
    updatedAt: timestamps[0]
  };
  await assertInvalid({ version: 1, entries: [{ ...validEntry, lifecycleState: 'mystery' }] });
  await assertInvalid({ version: 1, entries: [validEntry, validEntry] });
});

test('mutations publish through the injected atomic JSON writer', async (context) => {
  const applicationStateRoot = await mkdtemp(path.join(os.tmpdir(), 'ka-managed-thread-atomic-'));
  context.after(() => rm(applicationStateRoot, { recursive: true, force: true }));
  const writes = [];
  const index = createManagedThreadLocatorIndex({
    applicationStateRoot,
    now: makeClock(),
    writeJsonFileAtomicImpl: async (target, value) => {
      writes.push({ target, value });
      await writeFile(target, `${JSON.stringify(value)}\n`, 'utf8');
    }
  });

  await index.bindLocator(binding());
  await index.bindLocator(binding());
  await index.updateLocatorLifecycle(binding().threadId, 'draining');
  assert.equal(writes.length, 2, 'idempotent binds must not rewrite global state');
  assert.equal(writes[0].target, index.target);
  assert.deepEqual(Object.keys(writes[0].value).sort(), ['entries', 'version']);
});
