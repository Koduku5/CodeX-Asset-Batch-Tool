import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createAppServerNotificationRouter,
  notificationRouteFor
} from '../src/server/codex-app-server/notification-router.mjs';

const deferred = () => {
  let resolve;
  const promise = new Promise((complete) => { resolve = complete; });
  return { promise, resolve };
};

test('notification routes expose only the supported method/thread/turn/item identity fields', () => {
  assert.deepEqual(notificationRouteFor({
    method: 'item/completed',
    params: {
      thread: { id: 'thread-fallback' },
      turn: { id: 'turn-nested', threadId: 'thread-turn' },
      item: { id: 'item-nested', turnId: 'turn-item', threadId: 'thread-item' },
      threadId: 'thread-explicit',
      turnId: 'turn-explicit',
      itemId: 'item-explicit'
    }
  }), {
    method: 'item/completed',
    threadId: 'thread-explicit',
    turnId: 'turn-explicit',
    itemId: 'item-explicit'
  });

  assert.deepEqual(notificationRouteFor({
    method: 'turn/completed',
    params: { turn: { id: 'turn-2', threadId: 'thread-2' } }
  }), {
    method: 'turn/completed', threadId: 'thread-2', turnId: 'turn-2', itemId: null
  });
});
test('notification delivery is ordered, filterable, cancellable, and isolates callback failures', async () => {
  const subscriberErrors = [];
  const router = createAppServerNotificationRouter({
    onSubscriberError: (error, context) => subscriberErrors.push([error.message, context.route.itemId])
  });
  const gate = deferred();
  const events = [];
  router.subscribe({ method: 'item/completed', threadId: 'thread-a' }, async (_notification, route) => {
    events.push(`start:${route.itemId}`);
    if (route.itemId === 'item-1') await gate.promise;
    events.push(`end:${route.itemId}`);
  });
  router.subscribe({ itemId: 'item-1' }, () => { throw new Error('observer failed'); });
  const unsubscribe = router.subscribe('item/completed', (_notification, route) => {
    events.push(`all:${route.itemId}`);
  });

  const first = router.route({
    method: 'item/completed',
    params: { threadId: 'thread-a', itemId: 'item-1' }
  });
  const second = router.route({
    method: 'item/completed',
    params: { threadId: 'thread-a', itemId: 'item-2' }
  });
  await Promise.resolve();
  assert.deepEqual(events, ['start:item-1']);
  gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(events, [
    'start:item-1', 'end:item-1', 'all:item-1',
    'start:item-2', 'end:item-2', 'all:item-2'
  ]);
  assert.deepEqual(subscriberErrors, [['observer failed', 'item-1']]);

  assert.equal(unsubscribe(), true);
  assert.equal(unsubscribe(), false);
  await router.route({ method: 'item/completed', params: { itemId: 'item-3' } });
  assert.equal(events.includes('all:item-3'), false);
  await router.whenIdle();
  assert.equal(router.queuedCount, 0);
  assert.equal(router.subscriptionCount, 2);
});

test('notification queue is bounded and close rejects queued work without retaining history', async () => {
  const router = createAppServerNotificationRouter({ maxQueuedNotifications: 2 });
  const gate = deferred();
  router.subscribe({}, async (_notification, route) => {
    if (route.itemId === 'held') await gate.promise;
  });
  const held = router.route({ method: 'item/started', params: { itemId: 'held' } });
  const queued = router.route({ method: 'item/started', params: { itemId: 'queued' } });
  await assert.rejects(
    router.route({ method: 'item/started', params: { itemId: 'overflow' } }),
    ({ code }) => code === 'NOTIFICATION_QUEUE_OVERFLOW'
  );
  assert.equal(router.queuedCount, 2);
  gate.resolve();
  await Promise.all([held, queued]);
  await router.whenIdle();
  assert.equal(router.queuedCount, 0);

  const gateAfter = deferred();
  const routerAfter = createAppServerNotificationRouter({ maxQueuedNotifications: 2 });
  routerAfter.subscribe({}, async (_notification, route) => {
    if (route.itemId === 'active') await gateAfter.promise;
  });
  const active = routerAfter.route({ method: 'item/started', params: { itemId: 'active' } });
  const abandoned = routerAfter.route({ method: 'item/started', params: { itemId: 'abandoned' } });
  routerAfter.close();
  await assert.rejects(abandoned, ({ code }) => code === 'NOTIFICATION_ROUTER_CLOSED');
  gateAfter.resolve();
  await active;
  assert.equal(routerAfter.closed, true);
  assert.equal(routerAfter.queuedCount, 0);
  assert.equal(routerAfter.subscriptionCount, 0);
});
