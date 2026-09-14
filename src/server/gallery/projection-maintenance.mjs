import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { GalleryServiceError } from './errors.mjs';
import { assertSafePath, readSafeJson } from './path-safety.mjs';
import { syncGalleryDirectory, writeJsonAtomic } from './persistence.mjs';
import { assertProjectId, normalizeClock } from './service-contracts.mjs';
import { makeGallerySerializer } from './serialization.mjs';

const INTENT_VERSION = 1;
const STATUS_VERSION = 1;
const INTENT_ID = /^[a-f0-9]{32}$/u;
const BUSY_RETRY_DELAYS_MS = Object.freeze([15, 30, 60, 120]);
const INLINE_REPAIR_CODES = new Set([
  'GALLERY_BROWSE_PROJECTION_INVALID',
  'GALLERY_DATA_CHANGED',
  'GALLERY_DATA_INVALID',
  'GALLERY_DATA_UNSAFE'
]);
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export const galleryBrowseDirtyIntentPath = (projectRoot) => join(
  projectRoot,
  '.ka/state/gallery/browse-dirty-intent.json'
);

const uniqueStrings = (values) => [...new Set(values)].sort();
const validKeys = (values) => Array.isArray(values)
  && values.every((value) => typeof value === 'string' && value.length > 0
    && value.length <= 512 && !value.includes('\0'));

const validateIntent = (value, projectId) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join('\0') !== [
      'affectedAssetKeys', 'affectedStyleIds', 'full', 'intentId',
      'projectId', 'updatedAt', 'version'
    ].sort().join('\0')
    || value.version !== INTENT_VERSION || value.projectId !== projectId
    || !INTENT_ID.test(value.intentId)
    || typeof value.full !== 'boolean'
    || !validKeys(value.affectedAssetKeys) || !validKeys(value.affectedStyleIds)
    || !Number.isFinite(Date.parse(value.updatedAt))) {
    const error = new Error('图库浏览同步意图损坏');
    error.code = 'GALLERY_BROWSE_INTENT_INVALID';
    throw error;
  }
  return Object.freeze({
    ...value,
    affectedAssetKeys: Object.freeze(uniqueStrings(value.affectedAssetKeys)),
    affectedStyleIds: Object.freeze(uniqueStrings(value.affectedStyleIds))
  });
};

const idleStatus = (projectId, updatedAt) => Object.freeze({
  version: STATUS_VERSION,
  projectId,
  state: 'idle',
  phase: 'idle',
  processed: 0,
  total: 0,
  startedAt: null,
  updatedAt,
  completedAt: null,
  error: null
});

const publicError = (error) => Object.freeze({
  code: typeof error?.code === 'string' ? error.code : 'GALLERY_BROWSE_MAINTENANCE_FAILED',
  message: error instanceof GalleryServiceError
    ? error.message
    : '图库索引同步失败，请重试'
});

export const createGalleryProjectionMaintenanceOwner = ({
  resolveContext,
  calibrateAndPublish,
  refreshProjection,
  clock,
  onFailure = async () => {},
  fault = async () => {}
}) => {
  if ([resolveContext, calibrateAndPublish, refreshProjection, clock, onFailure, fault]
    .some((dependency) => typeof dependency !== 'function')) {
    throw new TypeError('gallery projection maintenance dependencies must be functions');
  }
  const serialize = makeGallerySerializer();
  const flights = new Map();
  const statuses = new Map();

  const resolve = async (projectId) => {
    const context = await resolveContext(assertProjectId(projectId));
    return { ...context, intentPath: galleryBrowseDirtyIntentPath(context.projectRoot) };
  };

  const readIntent = async (context) => {
    try {
      const raw = await readSafeJson(
        context.projectRoot,
        context.intentPath,
        { optional: true }
      );
      return raw === null ? null : validateIntent(raw, context.id);
    } catch (error) {
      if (error?.code === 'GALLERY_DATA_MISSING') return null;
      if (error?.code === 'GALLERY_BROWSE_INTENT_INVALID'
        || ['GALLERY_DATA_INVALID', 'GALLERY_DATA_CHANGED', 'GALLERY_DATA_UNSAFE']
          .includes(error?.code)) {
        return Object.freeze({
          version: INTENT_VERSION,
          projectId: context.id,
          intentId: '0'.repeat(32),
          full: true,
          affectedAssetKeys: Object.freeze([]),
          affectedStyleIds: Object.freeze([]),
          updatedAt: normalizeClock(clock),
          corrupted: true
        });
      }
      throw error;
    }
  };

  const writeIntent = async (context, input) => {
    const previous = await readIntent(context);
    const intent = Object.freeze({
      version: INTENT_VERSION,
      projectId: context.id,
      intentId: randomUUID().replaceAll('-', ''),
      full: Boolean(previous?.full || input.full),
      affectedAssetKeys: Object.freeze(uniqueStrings([
        ...(previous?.affectedAssetKeys ?? []),
        ...(input.affectedAssetKeys ?? [])
      ])),
      affectedStyleIds: Object.freeze(uniqueStrings([
        ...(previous?.affectedStyleIds ?? []),
        ...(input.affectedStyleIds ?? [])
      ])),
      updatedAt: normalizeClock(clock)
    });
    await writeJsonAtomic(context.projectRoot, context.intentPath, intent);
    return intent;
  };

  const clearIntent = async (context) => {
    try {
      await assertSafePath(context.projectRoot, context.intentPath, { type: 'file' });
      await rm(context.intentPath, { force: true });
      await syncGalleryDirectory(dirname(context.intentPath));
    } catch (error) {
      if (error?.code !== 'GALLERY_PATH_MISSING' && error?.code !== 'ENOENT') throw error;
    }
  };

  const setStatus = (projectId, patch) => {
    const previous = statuses.get(projectId) ?? idleStatus(projectId, normalizeClock(clock));
    const next = Object.freeze({ ...previous, ...patch, updatedAt: normalizeClock(clock) });
    statuses.set(projectId, next);
    return next;
  };

  const calibrateWithBusyRetry = async (input) => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await calibrateAndPublish(input);
      } catch (error) {
        if (error?.code !== 'GALLERY_MUTATION_BUSY'
          || attempt >= BUSY_RETRY_DELAYS_MS.length) throw error;
        await wait(BUSY_RETRY_DELAYS_MS[attempt]);
      }
    }
  };

  const maintainLocked = async (projectId, reason, interactionId = null) => {
    const startedAt = normalizeClock(clock);
    setStatus(projectId, {
      state: 'running', phase: reason === 'startup' ? 'recovering' : 'calibrating',
      processed: 0, total: 0, startedAt, completedAt: null, error: null
    });
    try {
      await fault({ projectId, stage: 'before-calibration' });
      const result = await calibrateWithBusyRetry({
        projectId,
        interactionId,
        onProgress: ({ phase, processed, total }) => setStatus(projectId, {
          state: 'running', phase, processed, total, error: null
        })
      });
      await fault({ projectId, stage: 'after-projection-publication' });
      const context = await resolve(projectId);
      await clearIntent(context);
      setStatus(projectId, {
        state: 'ready', phase: 'ready', completedAt: normalizeClock(clock), error: null
      });
      return result;
    } catch (error) {
      setStatus(projectId, {
        state: 'failed', phase: 'failed', completedAt: normalizeClock(clock),
        error: publicError(error)
      });
      try { await onFailure({ projectId, error, stage: 'maintenance' }); } catch { /* observation */ }
      throw error;
    }
  };

  const runMaintenance = ({ projectId, reason = 'refresh', interactionId = null } = {}) => {
    const id = assertProjectId(projectId);
    const active = flights.get(id);
    if (active) return active;
    const flight = serialize(id, () => maintainLocked(id, reason, interactionId));
    flights.set(id, flight);
    void flight.finally(() => {
      if (flights.get(id) === flight) flights.delete(id);
    }).catch(() => {});
    return flight;
  };

  const scheduleMaintenance = (projectId) => {
    queueMicrotask(() => { void runMaintenance({ projectId, reason: 'recovery' }).catch(() => {}); });
  };

  const commit = ({
    projectId,
    operation,
    intentInput = () => ({ full: true }),
    projectionInput = () => ({})
  }) => {
    const id = assertProjectId(projectId);
    if ([operation, intentInput, projectionInput].some((value) => typeof value !== 'function')) {
      throw new TypeError('gallery mutation operation and projection inputs are required');
    }
    return serialize(id, async () => {
      const context = await resolve(id);
      const prior = await readIntent(context);
      const intent = await writeIntent(context, intentInput());
      await fault({ projectId: id, stage: 'after-intent' });
      let result;
      try {
        result = await operation();
      } catch (error) {
        // A thrown business state machine may have crossed its own durable
        // commit seam (the lifecycle fault tests exercise exactly that case).
        // Keep the derived intent so restart can safely recalibrate; replaying
        // the projection never replays the business mutation.
        throw error;
      }
      try {
        await fault({ projectId: id, stage: 'after-business-commit' });
        const requested = projectionInput(result);
        await refreshProjection({
          projectId: id,
          ...requested,
          affectedAssetKeys: intent.full ? null : uniqueStrings([
            ...intent.affectedAssetKeys,
            ...(requested.affectedAssetKeys ?? [])
          ]),
          affectedStyleIds: intent.full ? null : uniqueStrings([
            ...intent.affectedStyleIds,
            ...(requested.affectedStyleIds ?? [])
          ])
        });
        if (prior) {
          await calibrateWithBusyRetry({ projectId: id, onProgress: () => {} });
        }
        await fault({ projectId: id, stage: 'after-local-projection-publication' });
        await clearIntent(context);
      } catch (error) {
        if (INLINE_REPAIR_CODES.has(error?.code)) {
          try {
            await calibrateWithBusyRetry({ projectId: id, onProgress: () => {} });
            await clearIntent(context);
            setStatus(id, {
              state: 'ready', phase: 'ready', processed: 0, total: 0,
              completedAt: normalizeClock(clock), error: null
            });
            return result;
          } catch (repairError) {
            error = repairError;
          }
        }
        setStatus(id, {
          state: 'pending', phase: 'queued', processed: 0, total: 0,
          startedAt: null, completedAt: null, error: null
        });
        try { await onFailure({ projectId: id, error, stage: 'mutation' }); } catch { /* observation */ }
        if (!['GALLERY_DATA_MISSING', 'GALLERY_BROWSE_PROJECTION_DEFERRED']
          .includes(error?.code)) scheduleMaintenance(id);
      }
      return result;
    });
  };

  const getStatus = async ({ projectId } = {}) => {
    const id = assertProjectId(projectId);
    const active = statuses.get(id);
    if (active?.state === 'pending') {
      scheduleMaintenance(id);
      return active;
    }
    if (active && ['running', 'failed'].includes(active.state)) return active;
    const context = await resolve(id);
    if (await readIntent(context)) {
      const pending = setStatus(id, {
        state: 'pending', phase: 'queued', processed: 0, total: 0,
        startedAt: null, completedAt: null, error: null
      });
      scheduleMaintenance(id);
      return pending;
    }
    return active ?? idleStatus(id, normalizeClock(clock));
  };

  const peekStatus = (projectId) => statuses.get(assertProjectId(projectId)) ?? null;

  const recoverPending = async ({ projects = [] } = {}) => {
    const recoveries = [];
    for (const project of projects) {
      const projectId = project?.metadata?.projectId ?? project?.projectId;
      if (typeof projectId !== 'string'
        || project?.metadata?.availability && project.metadata.availability !== 'available') continue;
      const context = await resolve(projectId);
      if (await readIntent(context)) {
        recoveries.push(runMaintenance({ projectId, reason: 'startup' }));
      }
    }
    return Promise.allSettled(recoveries);
  };

  return Object.freeze({ commit, getStatus, peekStatus, recoverPending, runMaintenance });
};
