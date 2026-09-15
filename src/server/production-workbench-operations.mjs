import { randomUUID } from 'node:crypto';
import { readProductionWorkbenchSource, writeProductionWorkbenchReadModelDelta,
  writeProductionWorkbenchReadModels } from './production-workbench-service.mjs';
import { readProductionWorkbenchPageCache } from './production-workbench-page-cache.mjs';
import { activeProductionRuns, readProductionContentView, productionJobIsRunning } from './production-workbench-content.mjs';
import { assertProductionOperation, initialProductionContent, noteBinding, productionAuthority,
  productionBasisRoot, productionDigest, productionError, readProductionBasis, readProductionContent,
  writeProductionBasis, writeProductionContent } from './production-workbench-storage.mjs';
import { withIdentityReviewOwner } from './screenplay-pipeline/merge-lock-execution.mjs';
import { ProductionNoteDraftStore } from './screenplay-pipeline/production-note-draft-store.mjs';
import { WorldOverviewStore } from './screenplay-pipeline/world-overview-store.mjs';
import { withSeriesSeal } from './screenplay-pipeline/series-run.mjs';
import { activeProductionPublications, productionContentFingerprint, publishReviewedProduction, synchronizeReviewedPublication } from './production-workbench-publication.mjs';
import { projectProductionWorkbenchWorkspace } from './production-workbench-workspace.mjs';
import { projectProductionWorkbenchIndex } from './production-workbench-index.mjs';

const active = new Map();
const unknownOutcome = (error) => error?.outcomeUnknown === true
  || /OUTCOME_UNKNOWN|RECOVERY_REQUIRED/u.test(error?.code ?? '')
  || error?.errors?.some(unknownOutcome) === true;
const requiredText = (value, label) => {
  if (typeof value !== 'string' || !value.trim() || value.length > 2_000_000) {
    throw productionError('PRODUCTION_CONTENT_INPUT_INVALID', `${label}必须是非空正文`, 400);
  }
  return value.replace(/\r\n?/gu, '\n').trim();
};

export function createProductionWorkbenchOperations({ workspace, supervisor, delivery, publicationOptions = {} }) {
  const inspectSource = async (project, source, { writeReadModels = false } = {}) => {
    const view = await readProductionContentView(project, source);
    if (writeReadModels) await writeProductionWorkbenchReadModels(project, view.data, view.state);
    return { ...view, source };
  };
  const inspect = async (project) => inspectSource(project,
    await readProductionWorkbenchSource(project, { workspaceRoot: workspace.workspaceRoot }));
  const productionDelta = (view, kind, assetKey = null) => {
    const production = view.data.production;
    const summary = { phase: production.phase, revision: production.revision,
      canGenerate: production.canGenerate, canRetry: production.canRetry,
      blockedReason: production.blockedReason, progress: structuredClone(production.progress),
      error: production.error, lock: structuredClone(production.lock) };
    if (kind === 'world') return { schemaVersion: 1, projectId: view.data.projectId, kind,
      production: { ...summary, world: structuredClone(production.world) } };
    const asset = view.data.assets.find(item => item.key === assetKey);
    return { schemaVersion: 1, projectId: view.data.projectId, kind,
      production: summary, workspace: asset ? projectProductionWorkbenchWorkspace(view.data, asset) : null };
  };
  const lockDelta = (view, snapshot, operationId) => {
    const index = projectProductionWorkbenchIndex(view.data, view.state);
    const keyMappings = snapshot.assets.map(asset => {
      const candidateIds = new Set(asset.candidateIds ?? []);
      const targets = view.data.assets.filter(next => next.assetId && (next.assetId === asset.assetId
        || candidateIds.size && next.candidateIds?.some(candidateId => candidateIds.has(candidateId))));
      const toKeys = [...new Set(targets.map(target => target.key))].sort();
      return { fromKey: asset.key, toKey: toKeys.length === 1 ? toKeys[0] : null,
        ambiguous: toKeys.length > 1, toKeys };
    });
    return { schemaVersion: 1, projectId: view.data.projectId, kind: 'lock', operationId,
      index, world: { schemaVersion: 1, projectId: view.data.projectId,
        revision: view.data.production.revision, world: view.data.production.world,
        worldOverview: view.data.worldOverview }, lock: view.data.production.lock, keyMappings,
      invalidatedKeys: [...new Set([...snapshot.assets.map(asset => asset.key), ...view.data.assets.map(asset => asset.key)])] };
  };
  const mutate = async (projectId, request, action, onCommitted = null, responseKind = null, assetKey = null) => {
    const project = await workspace.getProject(projectId);
    return withIdentityReviewOwner(project.projectRoot, request.operationId, async () => {
      const view = await inspect(project);
      const baseManifest = responseKind ? await readProductionWorkbenchPageCache(project) : null;
      const state = view.state ?? initialProductionContent(view.data);
      const operation = assertProductionOperation(state, request.operationId, request);
      if (operation.repeated) return responseKind ? productionDelta(view, responseKind, assetKey) : view.data;
      if (request.expectedRevision !== view.data.production.revision) {
        throw productionError('PRODUCTION_CONTENT_CONFLICT', '内容或资产关系已经变化，请核对最新内容后重新保存');
      }
      if (productionJobIsRunning(state.job)) throw productionError('PRODUCTION_CONTENT_BUSY', '正在生成制作内容，请等待本次生成结束');
      if (state.lock && ['publishing', 'failed'].includes(state.lock.state)) {
        throw productionError('PRODUCTION_PUBLICATION_PENDING', '请先完成原资产表发布重试，再修改制作内容');
      }
      const next = await action({ project, view, state });
      next.operations[operation.key] = operation.fingerprint;
      await writeProductionContent(project.projectRoot, next);
      onCommitted?.();
      const updated = responseKind ? await inspectSource(project, view.source) : await inspect(project);
      if (responseKind) await writeProductionWorkbenchReadModelDelta(project, updated.data, updated.state,
        { baseManifest, changedWorkspaceKeys: assetKey ? [assetKey] : [] });
      else await writeProductionWorkbenchReadModels(project, updated.data, updated.state);
      return responseKind ? productionDelta(updated, responseKind, assetKey) : updated.data;
    });
  };

  const lock = async ({ projectId, responseMode = 'full', ...request }) => {
    const project = await workspace.getProject(projectId);
    assertProductionOperation(null, request.operationId, request);
    return withIdentityReviewOwner(project.projectRoot, request.operationId, async () => {
      let state = await readProductionContent(project.projectRoot);
      const previous = state?.lock;
      const retry = previous?.operationId === request.operationId;
      if (retry && previous.requestHash !== productionDigest(request)) {
        throw productionError('PRODUCTION_OPERATION_CONFLICT', '同一发布操作不能修改原请求');
      }
      if (retry && previous.state === 'published') {
        await publishReviewedProduction({ project, workspace, snapshot: previous.snapshot,
          operationId: request.operationId, ...publicationOptions });
        const view = await inspect(project);
        if (view.data.production.lock.state !== 'published') {
          throw productionError('PRODUCTION_PUBLICATION_SUPERSEDED', '内容已继续修改，请核对后重新锁定');
        }
        await writeProductionWorkbenchReadModels(project, view.data, view.state);
        return responseMode === 'delta' ? lockDelta(view, previous.snapshot, request.operationId) : view.data;
      }
      if (!retry) {
        const view = await inspectSource(project,
          await readProductionWorkbenchSource(project, { workspaceRoot: workspace.workspaceRoot }), { writeReadModels: true });
        if (request.expectedRevision !== view.data.production.revision) {
          throw productionError('PRODUCTION_CONTENT_CONFLICT', '内容或资产关系已改变，请核对最新内容后锁定');
        }
        if (!view.data.production.lock.canLock || previous && ['publishing', 'failed'].includes(previous.state)) {
          throw productionError('PRODUCTION_LOCK_BLOCKED', view.data.production.lock.blockedReason);
        }
        state = view.state ?? initialProductionContent(view.data);
        state.lock = { operationId: request.operationId, requestHash: productionDigest(request),
          snapshot: structuredClone(view.data), contentFingerprint: productionContentFingerprint(view.data) };
      }
      state.lock = { ...state.lock, state: 'publishing', ownerPid: process.pid, error: null, result: null };
      activeProductionPublications.add(request.operationId);
      try {
        state = await writeProductionContent(project.projectRoot, state);
        const result = await withSeriesSeal(workspace, project, async () => {
          const published = await publishReviewedProduction({ project, workspace, snapshot: state.lock.snapshot,
            operationId: request.operationId, ...publicationOptions });
          await synchronizeReviewedPublication({ workspace, project, snapshot: state.lock.snapshot });
          return published;
        });
        if (state.lock.snapshot.sourceKind === 'external') state.authority = productionAuthority({
          ...state.lock.snapshot, formalRevision: result.formalAssetsSha256 });
        state.lock = { ...state.lock, state: 'published', ownerPid: null, result };
        await writeProductionContent(project.projectRoot, state);
        const view = await inspect(project);
        await writeProductionWorkbenchReadModels(project, view.data, view.state);
        return responseMode === 'delta' ? lockDelta(view, state.lock.snapshot, request.operationId) : view.data;
      } catch (error) {
        if (['EPERM', 'EBUSY', 'EACCES'].includes(error.code) && [error.path, error.dest]
          .some(target => typeof target === 'string' && target.endsWith('剧本资产制表.xlsx'))) {
          error = Object.assign(productionError('PRODUCTION_WORKBOOK_IN_USE',
            '无法替换资产表。请关闭 WPS 或 Excel 中打开的“剧本资产制表.xlsx”，确认输出目录可写后，再点击锁定出图队列重试。已生成内容会保留。'), { cause: error });
        }
        state.lock = { ...state.lock, state: 'failed', ownerPid: null, error: error.message };
        await writeProductionContent(project.projectRoot, state);
        try {
          const view = await inspect(project);
          await writeProductionWorkbenchReadModels(project, view.data, view.state);
        } catch { /* the publication error remains the authoritative failure */ }
        throw error;
      } finally { activeProductionPublications.delete(request.operationId); }
    });
  };

  const saveWorld = ({ projectId, responseMode = 'full', ...request }) => mutate(projectId, request, async ({ view, state }) => {
    if (!view.data.production.world.canEdit) throw productionError('PRODUCTION_WORLD_READONLY', '当前世界观不可编辑');
    state.world = { text: requiredText(request.text, '世界观'), genre: requiredText(request.genre, '题材') };
    return state;
  }, null, responseMode === 'delta' ? 'world' : null);
  const saveAsset = ({ projectId, responseMode = 'full', ...request }) => mutate(projectId, request, async ({ view, state }) => {
    const asset = view.data.assets.find((item) => item.key === request.assetKey);
    if (!asset || !view.data.production.assetsByKey[asset.key]?.canEdit) {
      throw productionError('PRODUCTION_ASSET_READONLY', '复用来源说明只读，或当前条目已不在清单中');
    }
    state.notes[asset.key] = { ...noteBinding(asset), text: requiredText(request.text, '制作说明'), manual: true };
    return state;
  }, null, responseMode === 'delta' ? 'asset' : null, request.assetKey);

  const run = async (project, job) => {
    const root = project.projectRoot;
    const basis = await readProductionBasis(root, job.basisId);
    const generationRoot = productionBasisRoot(root, basis.basisId);
    const worldStore = new WorldOverviewStore(generationRoot);
    const draftStore = new ProductionNoteDraftStore(generationRoot);
    let error = null;
    try {
      const current = await readProductionContent(root);
      const pendingWorld = await worldStore.readUnsettledOperation();
      if (pendingWorld) {
        await supervisor.generateWorldOverview({ projectId: project.projectId,
          operationId: pendingWorld.operationId, generationTarget: { approved: basis.approved, store: worldStore, attemptLimit: job.worldAttemptLimit ?? 6 } });
      }
      let world = current?.world ? { genre: current.world.genre, content: current.world.text }
        : basis.world ?? await worldStore.readCurrent();
      world ??= await supervisor.generateWorldOverview({ projectId: project.projectId,
        operationId: job.worldOperationId, generationTarget: { approved: basis.approved, store: worldStore, attemptLimit: job.worldAttemptLimit ?? 6 } });
      const initialNotesByAssetId = Object.fromEntries(basis.assets.filter((asset) => asset.productionNotes.trim())
        .map((asset) => [asset.key, asset.productionNotes]));
      // A manual save between attempts takes priority over an old missing item.
      for (const asset of basis.assets) {
        if (current?.notes[asset.key]?.text) initialNotesByAssetId[asset.key] = current.notes[asset.key].text;
      }
      await delivery.generateProductionNoteDraft({ projectId: project.projectId, operationId: job.operationId,
        approved: basis.approved, world: { genre: world.genre, content: world.content }, draftStore, initialNotesByAssetId,
        retryOperationId: job.noteRetryOperationId ?? null });
    } catch (cause) { error = cause; }
    await withIdentityReviewOwner(root, job.operationId, async () => {
      const current = await readProductionContent(root);
      if (current?.authority !== basis.authority || current.job?.operationId !== job.operationId) return;
      const [world, notes] = await Promise.all([worldStore.readCurrent(), draftStore.readCurrent()]);
      if (!current.world && world) current.world = { text: world.content, genre: world.genre };
      for (const entry of notes?.document.entries ?? []) {
        const asset = basis.assets.find((item) => item.key === entry.assetId);
        if (entry.completed && asset && !asset.isReuse && !current.notes[asset.key]?.manual) {
          current.notes[asset.key] = { ...noteBinding(asset), text: entry.productionNotes, manual: false };
        }
      }
      current.job = { ...current.job, status: error ? 'failed' : 'completed', ownerPid: null,
        error: error?.message ?? null, outcomeUnknown: unknownOutcome(error),
        failures: Object.fromEntries((error?.failures ?? []).map((item) => [item.assetId, item.message])) };
      await writeProductionContent(root, current);
    });
    await inspectSource(project,
      await readProductionWorkbenchSource(project, { workspaceRoot: workspace.workspaceRoot }), { writeReadModels: true });
  };

  const generate = async ({ projectId, ...request }) => {
    let launch = null;
    const result = await mutate(projectId, request, async ({ project, view, state }) => {
      if (!view.data.production.canGenerate) throw productionError('PRODUCTION_GENERATION_BLOCKED', view.data.production.blockedReason);
      const sameReview = view.basis && productionDigest(view.basis.sourceRevision) === productionDigest(view.data.review.sourceRevision);
      const retry = state.job && state.job.status !== 'completed'
        && (sameReview || state.job.outcomeUnknown || state.job.status === 'running');
      let basis = retry ? view.basis : null;
      if (!basis) {
        const basisId = randomUUID();
        const assets = structuredClone(view.data.assets);
        const approved = { sealId: basisId, sourceDraft: view.data.review.sourceRevision,
          sourceFingerprint: view.data.sourceFingerprint,
          assets: assets.map((asset) => ({ assetId: asset.key, draftAssetId: asset.draftAssetId,
            category: asset.category, assetName: asset.assetName,
            scriptSetting: asset.visualDescription ?? asset.scriptSetting,
            identityFacts: asset.identityFacts ?? [], relationships: asset.relationships ?? [],
            appearanceCount: asset.occurrences.length, sourceOrder: asset.sourceOrder,
            candidateIds: asset.candidateIds, identity: asset.identity })),
          occurrenceFacts: assets.flatMap((asset) => asset.occurrences.map((fact) => ({ ...fact, assetId: asset.key }))) };
        approved.sealHash = productionDigest(approved);
        basis = { basisId, authority: productionAuthority(view.data), sourceRevision: view.data.review.sourceRevision,
          approved, assets, world: view.data.production.world.text ? { genre: view.data.production.world.genre,
            content: view.data.production.world.text } : null };
        await writeProductionBasis(project.projectRoot, basis);
        state.generations.push(basisId);
        for (const asset of assets) if (!asset.isReuse && asset.productionNotes.trim()) {
          state.notes[asset.key] ??= { ...noteBinding(asset), text: asset.productionNotes, manual: false };
        }
      }
      const preserveWorldOperation = retry && (state.job.outcomeUnknown || state.job.status === 'running');
      state.job = { basisId: basis.basisId, status: 'running', ownerPid: process.pid, runId: randomUUID(),
        operationId: request.operationId, worldOperationId: preserveWorldOperation ? state.job.worldOperationId : `${request.operationId}:world`,
        worldAttemptLimit: preserveWorldOperation ? state.job.worldAttemptLimit ?? 6 : retry ? 5 : 6,
        noteRetryOperationId: retry ? request.operationId : null,
        error: null, outcomeUnknown: false, failures: {} };
      launch = { project, job: state.job };
      return state;
    }, () => {
      const key = launch.project.projectRoot;
      activeProductionRuns.add(launch.job.runId);
      const promise = run(launch.project, launch.job).finally(() => {
        active.delete(key); activeProductionRuns.delete(launch.job.runId);
      });
      // The committed job starts even when rendering the HTTP response fails.
      // A rejected settlement is projected as interrupted, never perpetually live.
      promise.catch(() => {});
      active.set(key, promise);
    });
    return result;
  };
  return { generate, saveWorld, saveAsset, lock,
    wait: async (projectId) => { const project = await workspace.getProject(projectId); await active.get(project.projectRoot); } };
}
