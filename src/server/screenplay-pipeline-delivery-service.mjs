import { productionNoteAssetsWithDraft, runProductionNoteDraftWorkers } from './screenplay-pipeline/production-note-draft-runner.mjs';
import { assertLegacyProductionEntryAllowed } from './screenplay-pipeline/legacy-production-entry-guard.mjs';
import { isDeepStrictEqual } from 'node:util';
import { attachNarrativeImportance } from './screenplay-pipeline/narrative-project.mjs';

import {
  buildCurrentFormalWorkbook as buildWorkbookDefault,
  reconcileCurrentFormalWorkbookCompletion as reconcileWorkbookDefault
} from '../../engine/scripts/lib/workbook/current-formal-workbook.mjs';
import { readScreenplayAgentPrompt } from './screenplay-pipeline/agent-prompt-resource.mjs';
import {
  isPublishedCurrentFormalAssets,
  projectApprovedAssetIdentities
} from './screenplay-pipeline/approved-formal-boundary.mjs';
import {
  CurrentFormalAssetsError,
  readCurrentFormalAssets as readFormalDefault,
  withdrawIncompleteCurrentFormalAssets as withdrawFormalDefault,
  writeCurrentFormalAssets as writeFormalDefault
} from './screenplay-pipeline/current-formal-assets.mjs';
import { ProductionNoteDraftStore } from './screenplay-pipeline/production-note-draft-store.mjs';
import {
  generateProductionNoteForAsset as generateNoteDefault
} from './screenplay-pipeline/production-note-service.mjs';
import { ScreenplayPipelineError } from './screenplay-pipeline/contracts.mjs';
import { createScreenplayExcelDelivery } from './screenplay-pipeline/excel-delivery.mjs';
import { IdentitySealStore } from './screenplay-pipeline/identity-seal-store.mjs';
import { WorldOverviewStore } from './screenplay-pipeline/world-overview-store.mjs';
import {
  admitScreenplaySchedulerProject,
  withScreenplayPoolCapacity
} from './screenplay-pipeline/scheduler-state.mjs';

export const createScreenplayPipelineDeliveryService = ({
  supervisor = null,
  workspace,
  runProductionNoteTurn,
  reconcileProductionNoteTurn = async ({ threadId, turnId }) => ({
    status: 'outcome_unknown', threadId, turnId
  }),
  readCurrentFormalAssets = readFormalDefault,
  withdrawIncompleteCurrentFormalAssets = withdrawFormalDefault,
  writeCurrentFormalAssets = writeFormalDefault,
  generateProductionNoteForAsset = generateNoteDefault,
  createProductionNoteDraftStore = (projectRoot) => new ProductionNoteDraftStore(projectRoot),
  withAgentSession = null,
  withWorkbookRepairAdmission = null,
  readPrompt = null,
  readApprovedAssetQueue = null,
  readWorldOverview = null,
  buildCurrentFormalWorkbook = buildWorkbookDefault,
  reconcileCurrentFormalWorkbookCompletion = reconcileWorkbookDefault
} = {}) => {
  if (!supervisor || typeof supervisor.generateWorldOverview !== 'function'
    || typeof supervisor.getStatus !== 'function'
    || typeof supervisor.runAdmittedWork !== 'function'
    || typeof supervisor.reconcileExcelCompletion !== 'function'
    || typeof supervisor.reconcileExcelRepair !== 'function'
    || typeof supervisor.repairExcelCompletion !== 'function'
    || !workspace || typeof workspace.getProject !== 'function'
    || typeof workspace.sharedAssetsRoot !== 'string'
    || typeof runProductionNoteTurn !== 'function'
    || typeof reconcileProductionNoteTurn !== 'function'
    || typeof readCurrentFormalAssets !== 'function'
    || typeof withdrawIncompleteCurrentFormalAssets !== 'function'
    || typeof writeCurrentFormalAssets !== 'function'
    || typeof generateProductionNoteForAsset !== 'function'
    || typeof createProductionNoteDraftStore !== 'function'
    || (withAgentSession !== null && typeof withAgentSession !== 'function')
    || (withWorkbookRepairAdmission !== null
      && typeof withWorkbookRepairAdmission !== 'function')
    || (typeof workspace?.workspaceRoot === 'string' && workspace.workspaceRoot
      && withWorkbookRepairAdmission === null)
    || typeof buildCurrentFormalWorkbook !== 'function'
    || typeof reconcileCurrentFormalWorkbookCompletion !== 'function'
    || (readPrompt !== null && typeof readPrompt !== 'function')
    || (readApprovedAssetQueue !== null && typeof readApprovedAssetQueue !== 'function')
    || (readWorldOverview !== null && typeof readWorldOverview !== 'function')) {
    throw new TypeError('screenplay pipeline delivery dependencies are invalid');
  }
  const readProductionNotePrompt = readPrompt ?? (() => readScreenplayAgentPrompt({
    sharedAssetsRoot: workspace.sharedAssetsRoot,
    task: 'production_note'
  }));
  const readApproved = readApprovedAssetQueue
    ?? ((projectRoot) => new IdentitySealStore(projectRoot).readCurrent());
  const readWorld = readWorldOverview
    ?? ((projectRoot) => new WorldOverviewStore(projectRoot).readCurrent());
  const runWithAgentSession = withAgentSession ?? (
    typeof workspace.workspaceRoot === 'string' && workspace.workspaceRoot
      ? async ({ projectId, operationId, authorizeWait }, operation) => {
          await admitScreenplaySchedulerProject(workspace.workspaceRoot, projectId);
          return withScreenplayPoolCapacity(workspace.workspaceRoot, {
            pool: 'production_note', projectId, operationId, authorizeWait
          }, operation);
        }
      : async (_identity, operation) => operation()
  );
  const runWithWorkbookRepairAdmission = withWorkbookRepairAdmission
    ?? (async (_projectId, operation) => operation());
  const validateStageInput = ({ projectId, operationId }) => {
    if (typeof projectId !== 'string' || !projectId
      || typeof operationId !== 'string' || !operationId) {
      throw new TypeError('projectId and operationId are required');
    }
  };

  const normalizeWorkbookFailure = (error, code, message) => {
    if (error instanceof ScreenplayPipelineError || error instanceof CurrentFormalAssetsError) {
      return error;
    }
    if (error?.constructor !== Error) return error;
    return new ScreenplayPipelineError(
      code,
      typeof error.message === 'string' && error.message.trim() ? error.message : message,
      error
    );
  };

  const readPublishedProductionNotes = async (projectId) => {
    const project = await workspace.getProject(projectId);
    const approved = await readApproved(project.projectRoot);
    const approvedAssets = projectApprovedAssetIdentities(approved);
    const formal = await readCurrentFormalAssets(project.projectRoot);
    if (formal === null) return null;
    const formalIdentities = formal.document.assets.map(({
      productionNotes: _productionNotes, importance: _importance, ...asset
    }) => asset);
    if (!isDeepStrictEqual(formalIdentities, approvedAssets)) {
      throw new ScreenplayPipelineError(
        'FORMAL_ASSETS_CURRENT_MISMATCH', '当前正式资产不属于本次审核通过队列'
      );
    }
    if (!isPublishedCurrentFormalAssets(formal.document, approvedAssets)) return null;
    return Object.freeze({
      completed: true,
      projectId,
      assetCount: formal.document.assets.length,
      formalAssetsSha256: formal.sha256
    });
  };

  const produceCurrentFormalAssets = async ({
    project, projectId, operationId, approved, world,
    authorizeNewWork: authorizeStageNewWork,
    authorizeCompletion: authorizeStageCompletion,
    commit: commitStage
  }) => {
    await authorizeStageCompletion();
    if (approved === null) {
      throw new ScreenplayPipelineError(
        'APPROVED_ASSET_QUEUE_REQUIRED', '人工审核尚未确认，不能生成制作说明'
      );
    }
    if (world === null) {
      throw new ScreenplayPipelineError(
        'WORLD_OVERVIEW_REQUIRED', '世界观尚未生成，不能生成制作说明'
      );
    }
    if (world.sourceSeal && (
      world.sourceSeal.sealId !== approved.sealId
      || world.sourceSeal.sealHash !== approved.sealHash
    )) {
      throw new ScreenplayPipelineError(
        'WORLD_OVERVIEW_SOURCE_MISMATCH', '世界观不属于当前审核通过队列'
      );
    }
    const approvedAssets = projectApprovedAssetIdentities(approved);
    let formal = await readCurrentFormalAssets(project.projectRoot);
    const formalIdentities = formal?.document?.assets?.map(({
      productionNotes: _productionNotes, importance: _importance, ...asset
    }) => asset) ?? null;
    if (formal !== null && !isDeepStrictEqual(formalIdentities, approvedAssets)) {
      throw new ScreenplayPipelineError(
        'FORMAL_ASSETS_CURRENT_MISMATCH', '当前正式资产不属于本次审核通过队列'
      );
    }
    if (formal !== null && isPublishedCurrentFormalAssets(formal.document, approvedAssets)) {
      return Object.freeze({
        completed: true,
        projectId,
        assetCount: formal.document.assets.length,
        formalAssetsSha256: formal.sha256
      });
    }

    const draftStore = createProductionNoteDraftStore(project.projectRoot);
    if (!draftStore || typeof draftStore.initialize !== 'function'
      || typeof draftStore.readCurrent !== 'function'
      || typeof draftStore.recordAttempt !== 'function'
      || typeof draftStore.armDispatch !== 'function'
      || typeof draftStore.recordDispatchIdentity !== 'function'
      || typeof draftStore.recordUnknownOutcome !== 'function'
      || typeof draftStore.clearUnknownOutcome !== 'function'
      || typeof draftStore.clearSettledDispatch !== 'function'
      || typeof draftStore.addProductionNotes !== 'function') {
      throw new TypeError('production note draft store is invalid');
    }
    const sourceSeal = { sealId: approved.sealId, sealHash: approved.sealHash };
    let draft = await commitStage(() => draftStore.initialize({
      sourceSeal,
      assetIds: approvedAssets.map(({ assetId }) => assetId)
    }));
    if (formal !== null) {
      for (const asset of formal.document.assets) {
        if (typeof asset.productionNotes !== 'string' || !asset.productionNotes.trim()) continue;
        const existing = draft.document.entries.find(({ assetId }) => assetId === asset.assetId);
        if (!existing?.completed) {
          await commitStage(() => draftStore.recordAttempt({
            sourceSeal, assetId: asset.assetId
          }));
          await commitStage(() => draftStore.addProductionNotes({
            sourceSeal, assetId: asset.assetId, productionNotes: asset.productionNotes
          }));
        }
      }
      draft = await draftStore.readCurrent();
      await commitStage(() => withdrawIncompleteCurrentFormalAssets(project.projectRoot, {
        expectedSha256: formal.sha256
      }));
      formal = null;
    }
    await runProductionNoteDraftWorkers({
      workspace, supervisor, projectId, operationId, approvedAssets, world, sourceSeal,
      draftStore, runWithAgentSession, authorizeStageNewWork, readProductionNotePrompt,
      runProductionNoteTurn, reconcileProductionNoteTurn, generateProductionNoteForAsset
    });
    formal = await commitStage(async () => {
      draft = await draftStore.readCurrent();
      const publishableAssets = productionNoteAssetsWithDraft(approvedAssets, draft);
      if (draft === null || !isPublishedCurrentFormalAssets(
        { assets: publishableAssets },
        approvedAssets
      )) {
        throw new ScreenplayPipelineError(
          'PRODUCTION_NOTES_INCOMPLETE', '制作说明尚未全部写入当前正式资产'
        );
      }
      const currentBeforePublish = await readCurrentFormalAssets(project.projectRoot);
      if (currentBeforePublish !== null) {
        if (!isPublishedCurrentFormalAssets(
          currentBeforePublish.document, approvedAssets
        )) {
          throw new ScreenplayPipelineError(
            'FORMAL_ASSETS_CURRENT_MISMATCH', '当前正式资产在制作说明发布前发生变化'
          );
        }
        return currentBeforePublish;
      }
      return writeCurrentFormalAssets(project.projectRoot, {
        expectedSha256: null,
        operationId: `${operationId}:publish-formal`,
        assets: await attachNarrativeImportance(project.projectRoot, publishableAssets,
          approved.assets)
      });
    });
    return Object.freeze({
      completed: true,
      projectId,
      assetCount: formal.document.assets.length,
      formalAssetsSha256: formal.sha256
    });
  };

  // The caller owns an immutable generation basis and an isolated draft store.
  // This entry never reads, withdraws or publishes Current Formal Assets.
  const generateProductionNoteDraft = async ({
    projectId, operationId, approved, world, draftStore, initialNotesByAssetId = {}, retryOperationId = null
  } = {}) => {
    validateStageInput({ projectId, operationId });
    if (!approved?.sealId || !approved?.sealHash || !Array.isArray(approved.assets)) {
      throw new ScreenplayPipelineError('APPROVED_ASSET_QUEUE_REQUIRED', '生成基准缺少已核实的资产清单');
    }
    const fixedApproved = structuredClone(approved), fixedWorld = structuredClone(world);
    const sourceSeal = { sealId: fixedApproved.sealId, sealHash: fixedApproved.sealHash };
    if (!fixedWorld?.genre?.trim() || !fixedWorld?.content?.trim()) {
      throw new ScreenplayPipelineError('WORLD_OVERVIEW_REQUIRED', '世界观尚未生成，不能生成制作说明');
    }
    if (fixedWorld.sourceSeal && !isDeepStrictEqual(fixedWorld.sourceSeal, sourceSeal)) {
      throw new ScreenplayPipelineError('WORLD_OVERVIEW_SOURCE_MISMATCH', '世界观不属于当前生成基准');
    }
    const approvedAssets = projectApprovedAssetIdentities(fixedApproved).map(asset => {
      const source = fixedApproved.assets.find(item => item.assetId === asset.assetId);
      return { ...asset, ...(source.identityFacts ? { identityFacts: structuredClone(source.identityFacts) } : {}),
        ...(source.relationships ? { relationships: structuredClone(source.relationships) } : {}) };
    });
    const ids = new Set(approvedAssets.map(({ assetId }) => assetId));
    if (ids.size !== approvedAssets.length || [...ids].some((id) => typeof id !== 'string' || !id.trim())) {
      throw new ScreenplayPipelineError('PRODUCTION_NOTE_DRAFT_SOURCE_MISMATCH', '生成基准必须包含唯一且非空的条目身份');
    }
    if (!initialNotesByAssetId || typeof initialNotesByAssetId !== 'object' || Array.isArray(initialNotesByAssetId)
      || Object.entries(initialNotesByAssetId).some(([id, notes]) => !ids.has(id) || typeof notes !== 'string' || !notes.trim())) {
      throw new ScreenplayPipelineError('PRODUCTION_NOTE_DRAFT_SOURCE_MISMATCH', '初始制作说明必须属于本次生成基准且内容非空');
    }
    const seedNotes = structuredClone(initialNotesByAssetId);
    const methods = ['initialize', 'readCurrent', 'recordAttempt', 'armDispatch', 'recordDispatchIdentity',
      'recordUnknownOutcome', 'clearUnknownOutcome', 'clearSettledDispatch', 'addProductionNotes'];
    if (!draftStore || methods.some((name) => typeof draftStore[name] !== 'function')) throw new TypeError('production note draft store is invalid');
    // Recovery must precede the outer stage admission. Calling it only from the
    // workers is too late when a dead process still owns production_notes_stage.
    if (typeof supervisor.recover === 'function') await supervisor.recover({ projectId });
    return supervisor.runAdmittedWork({ projectId, kind: 'production_notes_stage', key: 'production-notes', operationId },
      async ({ authorizeNewWork, authorizeCompletion, commit }) => {
        await authorizeCompletion();
        const draft = await commit(() => draftStore.initialize({ sourceSeal, assetIds: [...ids] }));
        if (retryOperationId) await commit(() => draftStore.grantRetries({ sourceSeal, operationId: retryOperationId }));
        for (const [assetId, productionNotes] of Object.entries(seedNotes)) {
          const entry = draft.document.entries.find((item) => item.assetId === assetId);
          // Existing text does not settle a remote invocation. Leave its exact
          // dispatch intact so the shared runner can reconcile it first.
          if (entry?.completed || entry?.uncertainDispatch) continue;
          await commit(() => draftStore.recordAttempt({ sourceSeal, assetId }));
          await commit(() => draftStore.addProductionNotes({ sourceSeal, assetId, productionNotes }));
        }
        const result = await runProductionNoteDraftWorkers({ workspace, supervisor, projectId, operationId,
          approvedAssets, world: fixedWorld, sourceSeal, draftStore, runWithAgentSession,
          authorizeStageNewWork: authorizeNewWork, readProductionNotePrompt,
          runProductionNoteTurn, reconcileProductionNoteTurn, generateProductionNoteForAsset,
          initialNotesByAssetId: seedNotes });
        await authorizeCompletion();
        return result;
      });
  };

  const generateProductionNotes = async ({ projectId, operationId } = {}) => {
    validateStageInput({ projectId, operationId });
    await assertLegacyProductionEntryAllowed((await workspace.getProject(projectId)).projectRoot);
    const existingStatus = await supervisor.getStatus({ projectId });
    if (existingStatus.run?.lifecycle === 'completed') {
      const published = await readPublishedProductionNotes(projectId);
      if (published !== null) return published;
    }
    try {
      if (typeof supervisor.recover === 'function') await supervisor.recover({ projectId });
      return await supervisor.runAdmittedWork({
        projectId, kind: 'production_notes_stage', key: 'production-notes', operationId
      }, async ({ authorizeNewWork, authorizeCompletion, commit }) => {
        const project = await workspace.getProject(projectId);
        const [approved, world] = await Promise.all([
          readApproved(project.projectRoot),
          readWorld(project.projectRoot)
        ]);
        return produceCurrentFormalAssets({
          project, projectId, operationId, approved, world,
          authorizeNewWork, authorizeCompletion, commit
        });
      });
    } catch (error) {
      if (error?.code !== 'SCREENPLAY_RUN_COMPLETED') throw error;
      const completed = await readPublishedProductionNotes(projectId);
      if (completed !== null) return completed;
      throw error;
    }
  };

  const generateExcel = createScreenplayExcelDelivery({
    supervisor,
    workspace,
    withWorkbookRepairAdmission: runWithWorkbookRepairAdmission,
    reconcileCurrentFormalWorkbookCompletion,
    buildCurrentFormalWorkbook,
    readCurrentFormalAssets,
    normalizeWorkbookFailure,
    validateStageInput
  });

  const readReusableWorldOverview = async (projectId) => {
    const project = await workspace.getProject(projectId);
    const [approved, world, status] = await Promise.all([
      readApproved(project.projectRoot),
      readWorld(project.projectRoot),
      supervisor.getStatus({ projectId })
    ]);
    if (world === null) return null;
    const expectedSeal = approved === null ? null : {
      sealId: approved.sealId,
      sealHash: approved.sealHash
    };
    if (expectedSeal === null
      || !isDeepStrictEqual(world.sourceSeal, expectedSeal)
      || world.sourceFingerprint !== status?.run?.sourceFingerprint) {
      throw new ScreenplayPipelineError(
        'WORLD_OVERVIEW_SOURCE_MISMATCH',
        '已提交世界观不属于当前剧本与审核通过队列'
      );
    }
    return Object.freeze({ genre: world.genre, content: world.content });
  };

  const finish = async ({ projectId, operationId } = {}) => {
    validateStageInput({ projectId, operationId });
    await assertLegacyProductionEntryAllowed((await workspace.getProject(projectId)).projectRoot);
    const world = await readReusableWorldOverview(projectId)
      ?? await supervisor.generateWorldOverview({
        projectId,
        operationId: `${operationId}:world-overview`
      });
    const productionNotes = await generateProductionNotes({
      projectId,
      operationId: `${operationId}:production-notes`
    });
    const excel = await generateExcel({
      projectId,
      operationId: `${operationId}:excel`
    });
    return Object.freeze({ completed: true, projectId, world, productionNotes, excel });
  };

  return Object.freeze({ finish, generateExcel, generateProductionNotes, generateProductionNoteDraft });
};
