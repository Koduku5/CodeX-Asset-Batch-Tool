import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createGalleryCommitGate,
  createGalleryReadScope,
  createSharedGalleryReadPool,
} from '../src/ui/services/gallery-read-lifecycle.mjs';

test('commit gate rejects A-B-A, slow-query, stale-page, and closed-session responses', () => {
  const gate = createGalleryCommitGate();
  const projectAFirst = gate.begin('session-1\0project-a\0query');
  gate.begin('session-1\0project-b\0query');
  const projectASecond = gate.begin('session-1\0project-a\0query');
  assert.equal(gate.isCurrent(projectAFirst, 'session-1\0project-a\0query'), false);
  assert.equal(gate.isCurrent(projectASecond, 'session-1\0project-a\0query'), true);

  const slowQuery = gate.begin('session-1\0project-a\0slow');
  const fastQuery = gate.begin('session-1\0project-a\0fast');
  assert.equal(gate.isCurrent(slowQuery, 'session-1\0project-a\0slow'), false);
  assert.equal(gate.isCurrent(fastQuery, 'session-1\0project-a\0fast'), true);

  const stalePage = gate.begin('session-1\0project-a\0page-2:generation-old');
  gate.begin('session-1\0project-a\0new-filter');
  assert.equal(gate.isCurrent(stalePage, 'session-1\0project-a\0page-2:generation-old'), false);

  const closing = gate.begin('session-1\0project-a\0query');
  gate.invalidate();
  assert.equal(gate.isCurrent(closing, 'session-1\0project-a\0query'), false);
});

test('exclusive gallery reads abort replacement and close without retaining controllers', () => {
  const scope = createGalleryReadScope();
  const first = scope.start('browse');
  const second = scope.start('browse');
  const detail = scope.start('detail:a');

  assert.equal(first.signal.aborted, true);
  assert.equal(second.signal.aborted, false);
  assert.equal(detail.signal.aborted, false);
  assert.equal(scope.activeCount, 2);

  second.finish();
  assert.equal(scope.activeCount, 1);
  scope.cancelAll();
  assert.equal(detail.signal.aborted, true);
  assert.equal(scope.activeCount, 0);
});

test('shared gallery single-flight aborts only after its final consumer leaves', async () => {
  const pool = createSharedGalleryReadPool();
  let starts = 0;
  let sharedSignal;
  const operation = (signal) => {
    starts += 1;
    sharedSignal = signal;
    return new Promise(() => {});
  };
  const first = pool.acquire('project-a\0image-a', operation);
  const second = pool.acquire('project-a\0image-a', operation);
  await Promise.resolve();

  assert.equal(starts, 1);
  assert.equal(first.promise, second.promise);
  first.release();
  assert.equal(sharedSignal.aborted, false);
  assert.equal(pool.activeCount, 1);
  second.release();
  assert.equal(sharedSignal.aborted, true);
  assert.equal(pool.activeCount, 0);
});

test('settled shared reads leave no active request behind', async () => {
  const pool = createSharedGalleryReadPool();
  const consumer = pool.acquire('project-a\0image-a', async () => 'ready');
  assert.equal(await consumer.promise, 'ready');
  await Promise.resolve();
  consumer.release();
  assert.equal(pool.activeCount, 0);
});

test('repeated gallery sessions and version switches keep request storage bounded', () => {
  const scope = createGalleryReadScope();
  for (let session = 0; session < 30; session += 1) {
    scope.start('browse');
    scope.cancelAll();
    assert.equal(scope.activeCount, 0);
  }
  let previous = null;
  for (let version = 0; version < 100; version += 1) {
    const current = scope.start('version');
    if (previous) assert.equal(previous.signal.aborted, true);
    previous = current;
    assert.equal(scope.activeCount, 1);
  }
  previous.finish();
  assert.equal(scope.activeCount, 0);
});
