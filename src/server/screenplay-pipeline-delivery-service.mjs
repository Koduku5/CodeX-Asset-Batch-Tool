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
  generateProductionNoteForAsset as generateNoteDefault,
  productionNotesFromResponse,
  projectProductionNoteWorkUnits
} from './screenplay-pipeline/production-note-service.mjs';
import { ScreenplayPipelineError } from './screenplay-pipeline/contracts.mjs';
import { createScreenplayExcelDelivery } from './screenplay-pipeline/excel-delivery.mjs';
import { IdentitySealStore } from './screenplay-pipeline/identity-seal-store.mjs';
import { WorldOverviewStore } from './screenplay-pipeline/world-overview-store.mjs';
import {
  admitScreenplaySchedulerProject,
  readScreenplaySchedulerStatus,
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

  const productionNoteOutcomeUnknown = (uncertainDispatch, cause = null) => {
    const error = new ScreenplayPipelineError(
      'PRODUCTION_NOTE_INVOCATION_OUTCOME_UNKNOWN',
      '制作说明 turn 的终态无法证明，已持久化阻塞，禁止重复派发',
      cause
    );
    error.outcomeUnknown = true;
    if (typeof uncertainDispatch?.threadId === 'string') {
      error.threadId = uncertainDispatch.threadId;
    }
    if (typeof uncertainDispatch?.turnId === 'string') {
      error.turnId = uncertainDispatch.turnId;
    }
    return error;
  };

  const runProductionNoteWorkers = async ({ workerCount, workUnits, runUnit }) => {
    let cursor = 0;
    let fenceError = null;
    const failures = [];
    const workers = Array.from({ length: Math.min(workerCount, workUnits.length) }, async () => {
      while (fenceError === null) {
        const index = cursor;
        cursor += 1;
        if (index >= workUnits.length) return;
        try {
          await runUnit(workUnits[index], index);
        } catch (error) {
          if (['SCREENPLAY_RUN_CANCELLED', 'SCREENPLAY_RUN_PAUSED', 'SCREENPLAY_RUN_FENCE_RETIRED']
            .includes(error?.code)) {
            fenceError = error;
            return;
          }
          failures.push({ assetId: workUnits[index].assetId, error });
        }
      }
    });
    await Promise.all(workers);
    if (fenceError !== null) throw fenceError;
    if (failures.length > 0) {
      const error = new ScreenplayPipelineError(
        'PRODUCTION_NOTES_PARTIALLY_FAILED',
        `${failures.length} 个资产的制作说明生成失败`
      );
      error.errors = failures.map(({ error: cause }) => cause);
      error.failures = failures.map(({ assetId, error: cause }) => ({
        assetId,
        code: cause?.code ?? null,
        message: cause?.message ?? String(cause)
      }));
      throw error;
    }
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
    const approvedById = new Map(approvedAssets.map((asset) => [asset.assetId, asset]));
    const assetsWithDraftNotes = (currentDraft) => approvedAssets.map((asset) => {
      const entry = currentDraft?.document?.entries
        ?.find(({ assetId }) => assetId === asset.assetId);
      return entry?.completed
        ? { ...asset, productionNotes: entry.productionNotes }
        : structuredClone(asset);
    });
    const workUnits = projectProductionNoteWorkUnits({
      route: 'internal_screenplay',
      assets: assetsWithDraftNotes(draft)
    });
    const schedulerStatus = typeof workspace.workspaceRoot === 'string' && workspace.workspaceRoot
      ? await readScreenplaySchedulerStatus(workspace.workspaceRoot)
      : null;
    const workerCount = schedulerStatus?.projects.find((entry) => entry.projectId === projectId)
      ?.episodeTicketLimit ?? 3;
    await runProductionNoteWorkers({
      workerCount,
      workUnits,
      runUnit: async (unit, index) => {
        await authorizeStageNewWork();
        const noteOperationId = `${operationId}:note:${index + 1}:${unit.assetId}`;
        return runWithAgentSession({
          projectId, operationId: noteOperationId, authorizeWait: authorizeStageNewWork
        }, () => (
          supervisor.runAdmittedWork({
            projectId, kind: 'production_note', key: unit.assetId, operationId: noteOperationId
          }, async ({ authorizeNewWork, authorizeCompletion, commit, recordInvocationIdentity }) => {
            const currentDraft = await draftStore.readCurrent();
            const currentEntry = currentDraft?.document?.entries
              ?.find(({ assetId }) => assetId === unit.assetId) ?? null;
            const uncertainDispatch = currentEntry?.uncertainDispatch ?? null;
            if (uncertainDispatch !== null) {
              if (typeof uncertainDispatch.threadId !== 'string'
                || typeof uncertainDispatch.turnId !== 'string') {
                throw productionNoteOutcomeUnknown(uncertainDispatch);
              }
              let reconciled;
              try {
                reconciled = await reconcileProductionNoteTurn({
                  threadId: uncertainDispatch.threadId,
                  turnId: uncertainDispatch.turnId
                });
              } catch (error) {
                throw productionNoteOutcomeUnknown(uncertainDispatch, error);
              }
              if (reconciled?.status !== 'terminal_reconciled'
                || !['failed', 'interrupted'].includes(reconciled.turnStatus)
                || reconciled.threadId !== uncertainDispatch.threadId
                || reconciled.turnId !== uncertainDispatch.turnId) {
                throw productionNoteOutcomeUnknown(uncertainDispatch);
              }
              await commit(() => draftStore.clearUnknownOutcome({
                sourceSeal,
                assetId: unit.assetId,
                operationId: uncertainDispatch.operationId,
                threadId: uncertainDispatch.threadId,
                turnId: uncertainDispatch.turnId,
                turnStatus: reconciled.turnStatus
              }));
            }
            await commit(() => draftStore.recordAttempt({ sourceSeal, assetId: unit.assetId }));
            try {
              return await generateProductionNoteForAsset({
                assetId: unit.assetId,
                operationId: noteOperationId,
                genre: world.genre,
                content: world.content,
                readPrompt: readProductionNotePrompt,
                runProductionNoteTurn: async (invocation, control) => {
                  try {
                    await commit(() => draftStore.armDispatch({
                      sourceSeal, assetId: unit.assetId, operationId: noteOperationId
                    }));
                  } catch (error) {
                    if (error?.code !== 'PRODUCTION_NOTE_INVOCATION_OUTCOME_UNKNOWN') throw error;
                    const blocked = (await draftStore.readCurrent())?.document?.entries
                      ?.find(({ assetId }) => assetId === unit.assetId)?.uncertainDispatch ?? null;
                    throw productionNoteOutcomeUnknown(blocked, error);
                  }
                  const recordExactIdentity = async ({ threadId, turnId }) => {
                    await commit(() => draftStore.recordDispatchIdentity({
                      sourceSeal,
                      assetId: unit.assetId,
                      operationId: noteOperationId,
                      threadId,
                      turnId
                    }));
                    if (typeof recordInvocationIdentity === 'function') {
                      await recordInvocationIdentity({ threadId, turnId });
                    }
                  };
                  let response;
                  try {
                    response = await runProductionNoteTurn(Object.freeze({
                      ...invocation,
                      projectId,
                      recordInvocationIdentity: recordExactIdentity
                    }), control);
                  } catch (error) {
                    if (error?.outcomeUnknown === true) throw error;
                    const hasExactIdentity = typeof error?.threadId === 'string' && error.threadId
                      && typeof error?.turnId === 'string' && error.turnId;
                    const settledTurnStatus = error?.turnStatus === 'completed_invalid'
                      ? 'completed_invalid'
                      : hasExactIdentity ? 'failed' : 'rejected';
                    await commit(() => draftStore.clearSettledDispatch({
                      sourceSeal,
                      assetId: unit.assetId,
                      operationId: noteOperationId,
                      threadId: hasExactIdentity ? error.threadId : null,
                      turnId: hasExactIdentity ? error.turnId : null,
                      turnStatus: settledTurnStatus
                    }));
                    throw error;
                  }
                  try {
                    productionNotesFromResponse(response);
                  } catch (error) {
                    const hasExactIdentity = typeof response?.threadId === 'string'
                      && response.threadId
                      && typeof response?.turnId === 'string' && response.turnId;
                    await commit(() => draftStore.clearSettledDispatch({
                      sourceSeal,
                      assetId: unit.assetId,
                      operationId: noteOperationId,
                      threadId: hasExactIdentity ? response.threadId : null,
                      turnId: hasExactIdentity ? response.turnId : null,
                      turnStatus: 'completed_invalid'
                    }));
                    throw error;
                  }
                  return response;
                },
                authorizeNewWork,
                authorizeCompletion,
                commit,
                loadFormalAsset: async (assetId) => {
                  const current = await draftStore.readCurrent();
                  const identity = approvedById.get(assetId) ?? null;
                  const entries = current?.document?.entries
                    ?.filter((entry) => entry.assetId === assetId) ?? [];
                  const entry = entries.length === 1 ? entries[0] : null;
                  return {
                    asset: identity === null || entry === null
                      ? null
                      : entry.completed
                        ? { ...identity, productionNotes: entry.productionNotes }
                        : structuredClone(identity)
                  };
                },
                addProductionNotes: async ({ assetId, expectedAsset, productionNotes }) => {
                  const identity = approvedById.get(assetId) ?? null;
                  if (identity === null || !isDeepStrictEqual(expectedAsset, identity)) {
                    throw new ScreenplayPipelineError(
                      'PRODUCTION_NOTE_DRAFT_SOURCE_MISMATCH',
                      '制作说明目标不属于当前审核通过队列'
                    );
                  }
                  const { entry } = await draftStore.addProductionNotes({
                    sourceSeal, assetId, operationId: noteOperationId, productionNotes
                  });
                  return { asset: { ...identity, productionNotes: entry.productionNotes } };
                }
              });
            } catch (error) {
              if (error?.outcomeUnknown !== true) throw error;
              const hasExactIdentity = typeof error.threadId === 'string' && error.threadId
                && typeof error.turnId === 'string' && error.turnId;
              const { entry } = await commit(() => draftStore.recordUnknownOutcome({
                sourceSeal,
                assetId: unit.assetId,
                operationId: noteOperationId,
                threadId: hasExactIdentity ? error.threadId : null,
                turnId: hasExactIdentity ? error.turnId : null
              }));
              throw productionNoteOutcomeUnknown(entry.uncertainDispatch, error);
            }
          })
        ));
      }
    });
    formal = await commitStage(async () => {
      draft = await draftStore.readCurrent();
      const publishableAssets = assetsWithDraftNotes(draft);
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

  const generateProductionNotes = async ({ projectId, operationId } = {}) => {
    validateStageInput({ projectId, operationId });
    const existingStatus = await supervisor.getStatus({ projectId });
    if (existingStatus.run?.lifecycle === 'completed') {
      const published = await readPublishedProductionNotes(projectId);
      if (published !== null) return published;
    }
    try {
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

  return Object.freeze({ finish, generateExcel, generateProductionNotes });
};
