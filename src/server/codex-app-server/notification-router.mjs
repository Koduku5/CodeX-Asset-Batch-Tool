import { createTransportError } from './errors.mjs';

const DEFAULT_MAX_QUEUED_NOTIFICATIONS = 256;

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const optionalIdentifier = (value) => typeof value === 'string' && value.length > 0 ? value : null;

export const notificationRouteFor = (notification) => {
  const params = isRecord(notification?.params) ? notification.params : {};
  const thread = isRecord(params.thread) ? params.thread : {};
  const turn = isRecord(params.turn) ? params.turn : {};
  const item = isRecord(params.item) ? params.item : {};
  return Object.freeze({
    method: typeof notification?.method === 'string' ? notification.method : '',
    threadId: optionalIdentifier(params.threadId)
      ?? optionalIdentifier(turn.threadId)
      ?? optionalIdentifier(item.threadId)
      ?? optionalIdentifier(thread.id),
    turnId: optionalIdentifier(params.turnId)
      ?? optionalIdentifier(item.turnId)
      ?? optionalIdentifier(turn.id),
    itemId: optionalIdentifier(params.itemId) ?? optionalIdentifier(item.id)
  });
};

const normalizeFilter = (filter) => {
  if (typeof filter === 'string') return Object.freeze({ method: filter });
  if (!isRecord(filter)) throw new TypeError('notification filter must be a method or filter object');
  const normalized = {};
  for (const field of ['method', 'threadId', 'turnId', 'itemId']) {
    if (filter[field] === undefined || filter[field] === null) continue;
    if (typeof filter[field] !== 'string' || filter[field].length === 0) {
      throw new TypeError(`${field} must be a non-empty string`);
    }
    normalized[field] = filter[field];
  }
  return Object.freeze(normalized);
};

const matches = (filter, route) => (
  Object.entries(filter).every(([field, expected]) => route[field] === expected)
);

export const createAppServerNotificationRouter = (options = {}) => {
  const maxQueuedNotifications = options.maxQueuedNotifications
    ?? DEFAULT_MAX_QUEUED_NOTIFICATIONS;
  if (!Number.isSafeInteger(maxQueuedNotifications) || maxQueuedNotifications < 1) {
    throw new TypeError('maxQueuedNotifications must be a positive safe integer');
  }
  const onSubscriberError = typeof options.onSubscriberError === 'function'
    ? options.onSubscriberError
    : () => {};
  const subscriptions = new Map();
  const queue = [];
  const idleWaiters = new Set();
  let nextSubscriptionId = 1;
  let draining = false;
  let closed = false;

  const resolveIdle = () => {
    if (draining || queue.length > 0) return;
    for (const resolve of idleWaiters) resolve();
    idleWaiters.clear();
  };

  const reportSubscriberError = (error, context) => {
    try {
      onSubscriberError(error, context);
    } catch {
      // Diagnostics must never break delivery to another subscriber.
    }
  };

  const drain = async () => {
    if (draining || closed) return;
    draining = true;
    try {
      while (!closed && queue.length > 0) {
        const entry = queue.shift();
        const route = notificationRouteFor(entry.notification);
        const listeners = [...subscriptions.values()]
          .filter(({ filter }) => matches(filter, route));
        for (const { listener } of listeners) {
          try {
            await listener(entry.notification, route);
          } catch (error) {
            reportSubscriberError(error, { notification: entry.notification, route });
          }
        }
        entry.resolve(route);
      }
    } finally {
      draining = false;
      resolveIdle();
    }
  };

  const route = (notification) => {
    if (closed) {
      return Promise.reject(createTransportError(
        'NOTIFICATION_ROUTER_CLOSED',
        'Codex App Server notification router is closed'
      ));
    }
    if (!isRecord(notification) || typeof notification.method !== 'string'
      || notification.method.length === 0 || Object.hasOwn(notification, 'id')) {
      return Promise.reject(createTransportError(
        'INVALID_APP_SERVER_NOTIFICATION',
        'Codex App Server notification must be an id-less object with a method'
      ));
    }
    if (queue.length + (draining ? 1 : 0) >= maxQueuedNotifications) {
      return Promise.reject(createTransportError(
        'NOTIFICATION_QUEUE_OVERFLOW',
        'Codex App Server notification queue exceeded its safety limit',
        {},
        { details: { maxQueuedNotifications } }
      ));
    }
    const promise = new Promise((resolve, reject) => {
      queue.push({ notification, resolve, reject });
    });
    void drain();
    return promise;
  };

  const subscribe = (filter, listener) => {
    if (closed) throw new Error('notification router is closed');
    if (typeof listener !== 'function') throw new TypeError('notification listener must be a function');
    const id = nextSubscriptionId;
    nextSubscriptionId += 1;
    subscriptions.set(id, { filter: normalizeFilter(filter), listener });
    let active = true;
    return () => {
      if (!active) return false;
      active = false;
      return subscriptions.delete(id);
    };
  };

  const whenIdle = () => {
    if (!draining && queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => idleWaiters.add(resolve));
  };

  const close = () => {
    if (closed) return;
    closed = true;
    subscriptions.clear();
    const error = createTransportError(
      'NOTIFICATION_ROUTER_CLOSED',
      'Codex App Server notification router is closed'
    );
    for (const entry of queue.splice(0)) entry.reject(error);
    for (const resolve of idleWaiters) resolve();
    idleWaiters.clear();
  };

  return Object.freeze({
    subscribe,
    route,
    whenIdle,
    close,
    get closed() { return closed; },
    get queuedCount() { return queue.length + (draining ? 1 : 0); },
    get subscriptionCount() { return subscriptions.size; }
  });
};
