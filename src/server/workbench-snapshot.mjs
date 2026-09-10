import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { isAbsolute, join, relative, resolve } from 'node:path';
import {
  classifyProjectExecutionLease,
  normalizeProjectExecutionLease
} from '../../engine/scripts/lib/pipeline_runtime.mjs';
import {
  withRecoveredPipelineTransactionSnapshot
} from '../../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs';
import { deriveAssetCounts } from './workbench-snapshot/asset-counts.mjs';
import { deriveAnalysisProgressSnapshot } from './workbench-snapshot/analysis-progress.mjs';
import { statusCounts, taskFromImageLock } from './workbench-snapshot/batch-status.mjs';
import { buildPipelineStages, deriveExternalAssetRoute, externalRegistrationSummary, idleBatchForPendingExternalRegistration } from './workbench-snapshot/pipeline-stages.mjs';
import {
  safeTime,
  taskFromExecutionLease
} from './workbench-snapshot/execution-projection.mjs';
import { deriveScreenplayExecutionProjection, projectExecutionStages } from './workbench-snapshot/screenplay-execution.mjs';
import { createJsonSourceReader } from './workbench-snapshot/json-source-reader.mjs';
import { createWorkbookSummaryReader } from './workbench-snapshot/workbook-summary.mjs';
import {
  MAX_SCREENPLAY_FILES,
  resolveWorkbenchScreenplayFile,
  WORKBENCH_FILES as FILES
} from './workbench-snapshot/storage-layout.mjs';
import { resolveProjectScreenplayRoot } from './project-storage/layout.mjs';
import {
  isPublishedCurrentFormalAssets,
  projectApprovedAssetIdentities
} from './screenplay-pipeline/approved-formal-boundary.mjs';
import { IdentitySealStore } from './screenplay-pipeline/identity-seal-store.mjs';
import { createEpisodeJsonDocument } from './screenplay-pipeline/episode-json-service.mjs';

export const WORKBENCH_SNAPSHOT_SCHEMA_VERSION = 3;
const POLL_AFTER_MS = 1000;
const RETRY_DELAY_MS = 20;
const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value);
const cleanText = (value, maxLength = 160) => typeof value === 'string'
  ? value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxLength) : '';

/**
 * Builds a redacted snapshot from the package's fixed progress files while the
 * transaction guard prevents a half-committed multi-file view. The only
 * mutation it may perform is deterministic recovery of an interrupted commit.
 */
export function createWorkbenchSnapshotReader(root, {
  now = () => new Date(),
  retryDelayMs = RETRY_DELAY_MS,
  pollAfterMs = POLL_AFTER_MS
} = {}) {
  const rootPath = resolve(root);
  const jsonCache = new Map();
  const directoryCache = new Map();
  const screenplayCache = new Map();
  let canonicalRootPromise = null;
  let screenplayRootPromise = null;
  const canonicalRoot = () => {
    canonicalRootPromise ??= realpath(rootPath);
    return canonicalRootPromise;
  };
  const screenplayRoot = () => {
    screenplayRootPromise ??= canonicalRoot().then(resolveProjectScreenplayRoot);
    return screenplayRootPromise;
  };

  const absolute = async (key) => {
    const configured = FILES[key];
    const screenplayOwned = configured.startsWith('@screenplay/');
    const resolvedRoot = await canonicalRoot();
    const base = screenplayOwned ? await screenplayRoot() : resolvedRoot;
    const candidate = screenplayOwned ? resolveWorkbenchScreenplayFile(base, key) : resolve(base, configured);
    const rel = relative(resolvedRoot, candidate);
    if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`固定来源越界：${key}`);
    return candidate;
  };
  const readWorkbookSummary = createWorkbookSummaryReader(resolve(rootPath, FILES.workbook));

  const { readJson, sourceEntry } = createJsonSourceReader({
    absolute,
    cache: jsonCache,
    retryDelayMs
  });

  const countDirectoryFiles = async (key, warnings) => {
    const source = await sourceEntry(key, warnings);
    if (source.state === 'missing') return { count: 0, known: true, source };
    if (source.state !== 'directory') return { count: null, known: false, source };
    const cached = directoryCache.get(key);
    if (cached && cached.mtimeMs === source.mtimeMs) return { count: cached.count, known: true, source };
    try {
      const entries = await readdir(await absolute(key), { withFileTypes: true });
      const unsafe = entries.some((entry) => entry.isSymbolicLink());
      if (unsafe) {
        warnings.push(`SOURCE_LINK_REJECTED:${key}`);
        return { count: null, known: false, source: { ...source, state: 'rejected' } };
      }
      const count = entries.filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.json')).length;
      directoryCache.set(key, { mtimeMs: source.mtimeMs, count });
      return { count, known: true, source };
    } catch {
      warnings.push(`SOURCE_UNREADABLE:${key}`);
      return { count: null, known: false, source: { ...source, state: 'unreadable' } };
    }
  };

  const inspectEpisodeOriginals = async (reading, warnings) => {
    const source = await sourceEntry('originals', warnings);
    if (source.state === 'missing') return { count: 0, known: true, source };
    if (source.state !== 'directory') return { count: null, known: false, source };
    const expectedEpisodes = Array.isArray(reading?.episodes)
      ? reading.episodes.filter((episode) => (
          Number.isSafeInteger(episode?.episodeIndex) && episode.episodeIndex >= 1
        ))
      : [];
    const sourceFingerprint = typeof reading?.sourceFingerprint === 'string'
      && /^[a-f0-9]{64}$/u.test(reading.sourceFingerprint)
      ? reading.sourceFingerprint
      : null;
    if (expectedEpisodes.length !== reading?.episodes?.length || sourceFingerprint === null
      || typeof reading?.normalizedText !== 'string' || !Array.isArray(reading?.sourceManifest)) {
      warnings.push('SCREENPLAY_EPISODE_JSON_INVALID');
      return { count: 0, known: true, source };
    }
    const directory = await absolute('originals');
    try {
      const entries = await readdir(directory, { withFileTypes: true });
      if (entries.some((entry) => entry.isSymbolicLink())) {
        warnings.push('SOURCE_LINK_REJECTED:originals');
        return { count: null, known: false, source: { ...source, state: 'rejected' } };
      }
    } catch {
      warnings.push('SOURCE_UNREADABLE:originals');
      return { count: null, known: false, source: { ...source, state: 'unreadable' } };
    }
    let count = 0;
    for (const sourceEpisode of expectedEpisodes) {
      const episodeIndex = sourceEpisode.episodeIndex;
      const target = join(directory, `第${String(episodeIndex).padStart(4, '0')}集.json`);
      try {
        const info = await lstat(target);
        if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > 8 * 1024 * 1024) {
          warnings.push('SCREENPLAY_EPISODE_JSON_INVALID');
          continue;
        }
        const bytes = await readFile(target);
        if (bytes.length !== info.size) {
          warnings.push('SCREENPLAY_EPISODE_JSON_CHANGED');
          continue;
        }
        const episode = JSON.parse(bytes.toString('utf8'));
        const expected = createEpisodeJsonDocument(reading, sourceEpisode);
        if (!isDeepStrictEqual(episode, expected)) {
          warnings.push('SCREENPLAY_EPISODE_JSON_INVALID');
          continue;
        }
        count += 1;
      } catch (error) {
        if (error?.code !== 'ENOENT') warnings.push('SCREENPLAY_EPISODE_JSON_INVALID');
      }
    }
    return { count, known: true, source };
  };

  const readScreenplays = async (warnings, preferredSources = []) => {
    const source = await sourceEntry('screenplays', warnings);
    const unavailable = (state, label, observedSource = source) => ({
      known: state === 'empty',
      state,
      count: state === 'empty' ? 0 : null,
      files: [],
      filename: null,
      label,
      truncated: false,
      source: observedSource
    });
    if (source.state === 'missing') return unavailable('empty', '尚未导入剧本');
    if (source.state !== 'directory') return unavailable('unavailable', '剧本来源不可用');

    let names;
    const cached = screenplayCache.get('screenplays');
    if (cached && cached.mtimeMs === source.mtimeMs) {
      names = cached.names;
      warnings.push(...cached.warnings);
    } else {
      try {
        const entries = await readdir(await absolute('screenplays'), { withFileTypes: true });
        names = [];
        const scanWarnings = [];
        for (const entry of entries) {
          const candidate = entry.name;
          if (!/\.(?:txt|md|docx)$/iu.test(candidate)) continue;
          if (entry.isSymbolicLink()) {
            scanWarnings.push('SOURCE_LINK_REJECTED:screenplays');
            continue;
          }
          if (!entry.isFile()) continue;
          if (
            candidate.length < 1 || candidate.length > 255 ||
            /[\\/\u0000-\u001f\u007f]/u.test(candidate)
          ) {
            scanWarnings.push('SCREENPLAY_FILENAME_REJECTED');
            continue;
          }
          names.push(candidate);
        }
        const verifiedSource = await sourceEntry('screenplays', warnings);
        if (verifiedSource.state !== 'directory') {
          return unavailable('unavailable', '剧本来源不可用', verifiedSource);
        }
        if (verifiedSource.mtimeMs !== source.mtimeMs) {
          warnings.push('SOURCE_CHANGED_DURING_READ:screenplays');
          return unavailable('unavailable', '剧本来源更新中', { ...verifiedSource, state: 'changed' });
        }
        names.sort((left, right) => left.localeCompare(right, 'zh-CN', { numeric: true, sensitivity: 'base' }));
        const cachedWarnings = [...new Set(scanWarnings)];
        warnings.push(...cachedWarnings);
        screenplayCache.set('screenplays', { mtimeMs: verifiedSource.mtimeMs, names, warnings: cachedWarnings });
      } catch {
        warnings.push('SOURCE_UNREADABLE:screenplays');
        return unavailable('unavailable', '剧本来源不可用', { ...source, state: 'unreadable' });
      }
    }

    const actualByFoldedName = new Map(names.map((name) => [name.toLocaleLowerCase('zh-CN'), name]));
    const preferred = [];
    const preferredSet = new Set();
    for (const value of Array.isArray(preferredSources) ? preferredSources : []) {
      if (typeof value !== 'string' || /[\\/\u0000-\u001f\u007f]/u.test(value)) continue;
      const actual = actualByFoldedName.get(value.toLocaleLowerCase('zh-CN'));
      if (actual && !preferredSet.has(actual)) {
        preferred.push(actual);
        preferredSet.add(actual);
      }
      if (preferredSet.size === names.length) break;
    }
    const ordered = [...preferred, ...names.filter((name) => !preferredSet.has(name))];
    const count = ordered.length;
    const files = ordered.slice(0, MAX_SCREENPLAY_FILES);
    const filename = files[0] || null;
    return {
      known: true,
      state: count === 0 ? 'empty' : count === 1 ? 'ready' : 'multiple',
      count,
      files,
      filename,
      label: count === 0 ? '尚未导入剧本' : count === 1 ? filename : `${filename} 等 ${count} 个文件`,
      truncated: count > files.length,
      source
    };
  };

  const getSnapshotUnlocked = async ({
    approvedRevision = null,
    approvedQueueUnavailable = false
  } = {}) => {
    const warnings = [];
    const sources = {};
    const capture = async (key) => {
      const result = await readJson(key, warnings);
      sources[key] = result.source;
      return result.value;
    };
    const [reading, pending, pagination, overview, assetCountProjection, formalAssets, storedExternalRegistration, visualSpecs, mainQueue, mainProgress, redrawQueue, redrawProgress, worldRecords, workbookReceiptValue] = await Promise.all([
      capture('reading'), capture('pending'), capture('worldPagination'), capture('worldOverview'),
      capture('assetCountProjection'),
      capture('formalAssets'), capture('externalAssetRegistration'),
      capture('visualSpecsProgress'),
      capture('mainQueue'), capture('mainProgress'), capture('redrawQueue'), capture('redrawProgress'), capture('worldRecords'),
      capture('workbookReceipt')
    ]);
    const currentPipelineReading = reading?.owner === 'screenplay-pipeline'
      && ['ready', 'frozen'].includes(reading?.phase)
      && Array.isArray(reading?.episodes);
    const [originals, analyses, workbookSource, lockResult, executionLockResult] = await Promise.all([
      currentPipelineReading
        ? inspectEpisodeOriginals(reading, warnings)
        : countDirectoryFiles('originals', warnings),
      countDirectoryFiles('analyses', warnings),
      sourceEntry('workbook', warnings), readJson('lock', warnings), readJson('executionLock', warnings)
    ]);
    const screenplay = await readScreenplays(warnings, reading?.sources ?? reading?.sourceManifest);
    if (currentPipelineReading && approvedQueueUnavailable) {
      warnings.push('APPROVED_ASSET_QUEUE_UNAVAILABLE');
    }
    const currentApprovedAssets = projectApprovedAssetIdentities(approvedRevision);
    const currentFormalPublished = currentPipelineReading
      && isPublishedCurrentFormalAssets(
        formalAssets,
        currentApprovedAssets
      );
    const visibleFormalAssets = currentPipelineReading && !currentFormalPublished
      ? null
      : formalAssets;
    const visibleMainQueue = currentPipelineReading && !currentFormalPublished
      ? null
      : mainQueue;
    const lockSource = lockResult.source;
    sources.screenplays = screenplay.source;
    sources.originals = originals.source; sources.analyses = analyses.source; sources.workbook = workbookSource; sources.lock = lockSource;

    const assetCounts = deriveAssetCounts({
      projection: assetCountProjection,
      reading,
      formalAssets: visibleFormalAssets,
      formalAssetsSource: sources.formalAssets,
      worldRecords,
      warnings
    });
    const pendingItems = Array.isArray(pending) ? pending : Array.isArray(pending?.items) ? pending.items : null;
    const pendingSummary = pendingItems
      ? { known: true, count: pendingItems.filter((item) => !cleanText(item?.status, 32) || cleanText(item?.status, 32).toLowerCase() === 'pending').length }
      : { known: false };

    const timestamp = now();
    const nowMs = timestamp instanceof Date ? timestamp.getTime() : new Date(timestamp).getTime();
    let executionLease = null;
    let executionLeaseState = null;
    let executionLeaseValidated = false;
    if (executionLockResult.source.state === 'present') {
      try {
        executionLease = normalizeProjectExecutionLease(executionLockResult.value);
        executionLeaseState = await classifyProjectExecutionLease(executionLease, { nowMs });
        executionLeaseValidated = true;
      } catch {
        warnings.push('EXECUTION_LEASE_INVALID');
      }
    } else if (executionLockResult.source.state !== 'missing') {
      warnings.push('EXECUTION_LEASE_UNAVAILABLE');
    }
    const externalAssetRoute = deriveExternalAssetRoute(
      storedExternalRegistration,
      visibleMainQueue,
      cleanText
    );
    const externalAssetRegistration = currentPipelineReading ? null : externalAssetRoute.registration;
    const externalRegistrationPendingBuild = currentPipelineReading ? false : externalAssetRoute.pendingBuild;
    let mainBatch = statusCounts(visibleMainQueue, mainProgress, 'main', warnings);
    if (externalRegistrationPendingBuild) {
      mainBatch = idleBatchForPendingExternalRegistration();
    }
    const redrawBatch = statusCounts(redrawQueue, redrawProgress, 'directory-redraw', warnings);
    const imageLockTask = taskFromImageLock(lockResult.value, visibleMainQueue, warnings);
    if (!externalRegistrationPendingBuild && imageLockTask && mainBatch.mode !== 'active' && redrawBatch.mode !== 'active') {
      mainBatch = { ...mainBatch, mode: 'active', backend: imageLockTask.backend, activeTask: imageLockTask };
    }
    const executionTask = executionLeaseState === 'active'
      ? taskFromExecutionLease(executionLease)
      : null;
    if (!externalRegistrationPendingBuild && executionTask?.backend === 'builtin' && executionLease.phase === 'generation') {
      const activeTask = mainBatch.activeTask
        ? { ...mainBatch.activeTask, taskId: executionTask.taskId, startedAt: executionTask.startedAt }
        : executionTask;
      mainBatch = { ...mainBatch, mode: 'active', backend: activeTask.backend, activeTask };
    }
    const activeBatches = [mainBatch, redrawBatch].filter((batch) => batch.mode === 'active');
    let batch;
    if (activeBatches.length > 1) {
      warnings.push('MULTIPLE_ACTIVE_BACKENDS');
      batch = { scope: 'conflict', operation: null, mode: 'warning', integrity: 'status-only', counts: { known: false }, backend: 'multiple', backendCounts: {}, activeTask: null };
    } else if (activeBatches.length === 1) batch = activeBatches[0];
    else if (mainBatch.mode === 'warning' || redrawBatch.mode === 'warning') batch = mainBatch.mode === 'warning' ? mainBatch : redrawBatch;
    else if (redrawBatch.counts.known && redrawBatch.counts.total > 0) batch = redrawBatch;
    else if (mainBatch.counts.known) batch = mainBatch;
    else batch = { scope: 'none', operation: null, mode: 'none', integrity: 'status-only', counts: { known: false }, backend: 'none', backendCounts: {}, activeTask: null };

    const currentPipelineEpisodes = currentPipelineReading
      ? reading.episodes.map((episode) => Number(episode?.episodeIndex)).filter(Number.isInteger)
      : [];
    const discovered = Array.isArray(reading?.discoveredEpisodes)
      ? [...new Set(reading.discoveredEpisodes.map(Number).filter(Number.isInteger))]
      : [...new Set(currentPipelineEpisodes)];
    const episodeTotal = discovered.length || (originals.known ? originals.count : 0);
    const splitDone = originals.known
      ? Math.min(originals.count, episodeTotal || originals.count)
      : null;
    const splitComplete = episodeTotal > 0 && splitDone === episodeTotal;
    const currentFormalAssets = currentFormalPublished && Array.isArray(visibleFormalAssets?.assets)
      ? visibleFormalAssets.assets
      : null;
    const readingStatus = cleanText(reading?.status, 32) || (currentPipelineReading
      ? currentApprovedAssets !== null
        ? 'complete'
        : analyses.known && analyses.count > 0 ? 'in_progress' : ''
      : '');
    let {
      analysisComplete,
      analysisDetail,
      analysisStageProgress,
      analysisTask,
      currentEpisode
    } = deriveAnalysisProgressSnapshot({
      reading, readingStatus, discovered, episodeTotal, analyses
    });
    if (currentPipelineReading) {
      analysisComplete = currentApprovedAssets !== null;
      if (analysisComplete) {
        analysisStageProgress = { mode: 'determinate', done: episodeTotal, total: episodeTotal };
      }
    }
    const splitState = splitComplete
      ? 'complete'
      : episodeTotal > 0
        ? currentPipelineReading ? 'waiting' : 'active'
        : 'idle';
    const analysisState = analysisComplete ? 'complete' : readingStatus === 'in_progress' ? 'active' : splitComplete ? 'waiting' : 'idle';
    const overviewComplete = cleanText(overview?.content, 1).length > 0
      && ((isObject(pagination) && pagination.complete === true) || currentPipelineReading);
    const { ready: workbookReady } = await readWorkbookSummary({
      workbookSource, receiptSource: sources.workbookReceipt,
      receiptValue: workbookReceiptValue, warnings
    });
    const currentWorkbookReady = currentPipelineReading
      ? currentFormalPublished && workbookReady
      : workbookReady;
    const pageSize = Number.isInteger(pagination?.pageSize) && pagination.pageSize > 0 ? pagination.pageSize : 40;
    const pageTotal = Number.isInteger(pagination?.totalRecords) && pagination.totalRecords >= 0
      ? Math.ceil(pagination.totalRecords / pageSize) : null;
    const pageDone = Array.isArray(pagination?.coveredOffsets) ? pagination.coveredOffsets.length : null;
    const overviewState = overviewComplete ? 'complete' : analysisComplete && pagination ? 'active' : analysisComplete ? 'waiting' : 'idle';
    const visualTotal = currentApprovedAssets !== null
      ? currentApprovedAssets.length
      : Number.isInteger(visualSpecs?.total) && visualSpecs.total >= 0 ? visualSpecs.total : null;
    const visualCompleted = currentFormalAssets !== null
      ? currentFormalAssets.length
      : currentApprovedAssets !== null
        ? Array.isArray(visualSpecs?.completedAssetIds)
          ? visualSpecs.completedAssetIds.filter((value) => typeof value === 'string' && value.trim()).length
          : 0
        : Array.isArray(visualSpecs?.completedAssetIds)
      ? visualSpecs.completedAssetIds.filter((value) => typeof value === 'string' && value.trim()).length
      : null;
    const visualComplete = currentPipelineReading
      ? currentFormalPublished && overviewComplete
      : visualTotal !== null && visualCompleted !== null && visualCompleted === visualTotal
        && visualSpecs?.status === 'complete';
    const visualActive = visualSpecs?.status === 'in_progress' && !visualComplete;
    const visualState = visualComplete ? 'complete' : visualActive ? 'active' : overviewComplete ? 'waiting' : 'idle';
    const excelState = currentWorkbookReady ? 'complete' : visualComplete ? 'waiting' : 'idle';
    const generationState = batch.mode === 'active' ? 'active' : batch.mode === 'complete' ? 'complete' : batch.mode === 'warning' ? 'warning' : 'waiting';
    const stages = buildPipelineStages({
      splitState, analysisState, overviewState, visualState, excelState, generationState,
      episodeTotal, splitDone, analysisStageProgress, analysisDetail,
      currentEpisode,
      pageTotal, pageDone, visualTotal, visualCompleted, visualActive, overviewComplete,
      batch, externalRegistration: externalAssetRegistration
    });

    const startedAtMs = Date.parse(reading?.pipelineStartedAt || '');
    const { control, currentTask, execution, executionActive, executionKnown, phase } =
      await deriveScreenplayExecutionProjection(rootPath, currentPipelineReading ? reading : null, {
        analysisTask,
        batch,
        currentWorkbookReady,
        executionLease,
        executionLeaseState,
        executionLeaseValidated,
        executionLockSource: executionLockResult.source,
        externalAssetRegistration,
        pendingSummary,
        pipelinePhaseInputs: {
          splitComplete, analysisComplete, overviewComplete, overviewState, visualComplete
        },
        readingStatus,
        screenplay,
        visualActive,
        visualSpecs
      });
    return {
      schemaVersion: WORKBENCH_SNAPSHOT_SCHEMA_VERSION,
      observedAt: timestamp instanceof Date ? timestamp.toISOString() : new Date(timestamp).toISOString(),
      pollAfterMs,
      pipeline: {
        phase,
        state: !executionKnown ? 'warning'
          : executionActive ? 'active'
          : phase === 'complete' ? 'complete'
            : batch.mode === 'warning' ? 'warning' : 'waiting',
        startedAt: safeTime(startedAtMs),
        elapsedSeconds: Number.isFinite(startedAtMs) ? Math.max(0, Math.floor((nowMs - startedAtMs) / 1000)) : null,
        stages: projectExecutionStages(stages, execution),
        ...(externalAssetRegistration ? {
          externalAssetRegistration: externalRegistrationSummary(
            externalAssetRegistration,
            externalRegistrationPendingBuild
          )
        } : {}),
        currentTask,
        execution,
        control
      },
      assetCounts,
      screenplay: {
        known: screenplay.known,
        state: screenplay.state,
        count: screenplay.count,
        files: screenplay.files,
        filename: screenplay.filename,
        label: screenplay.label,
        truncated: screenplay.truncated
      },
      batch,
      pending: pendingSummary,
      warnings: [...new Set(warnings)].slice(0, 16),
      source: {
        mode: 'read-only-cache',
        lockPresent: lockSource.state === 'present',
        files: Object.fromEntries(Object.entries(sources).map(([key, value]) => [key, { state: value.state, observedAt: safeTime(value.mtimeMs) }]))
      }
    };
  };
  const captureSnapshot = async () => {
    const cacheRoot = await screenplayRoot();
    let info;
    try {
      info = await lstat(cacheRoot);
    } catch (error) {
      if (error?.code === 'ENOENT') return getSnapshotUnlocked();
      throw error;
    }
    if (!info.isDirectory() || info.isSymbolicLink()) return getSnapshotUnlocked();
    const approvedStore = new IdentitySealStore(rootPath);
    let approvedRevision = null;
    let approvedQueueUnavailable = false;
    try {
      const currentInfo = await lstat(approvedStore.currentPath);
      if (!currentInfo.isFile() || currentInfo.isSymbolicLink()) {
        approvedQueueUnavailable = true;
      } else {
        approvedRevision = await approvedStore.readCurrent();
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') approvedQueueUnavailable = true;
    }
    return withRecoveredPipelineTransactionSnapshot(
      cacheRoot,
      () => getSnapshotUnlocked({ approvedRevision, approvedQueueUnavailable })
    );
  };
  let pendingSnapshot = null;
  const getSnapshot = () => {
    if (pendingSnapshot !== null) return pendingSnapshot;
    // Project cards and the selected workspace poll the same reader. Share only
    // the in-flight capture so they cannot flood the transaction lock; the next
    // completed polling cycle still reads the latest persisted state.
    pendingSnapshot = captureSnapshot().finally(() => { pendingSnapshot = null; });
    return pendingSnapshot;
  };
  return Object.freeze({ getSnapshot });
}

export async function getSnapshot(root, options) {
  return createWorkbenchSnapshotReader(root, options).getSnapshot();
}
