import { isDeepStrictEqual } from 'node:util';

import { projectApprovedAssetIdentities } from './screenplay-pipeline/approved-formal-boundary.mjs';
import { readScreenplayAgentPrompt } from './screenplay-pipeline/agent-prompt-resource.mjs';
import { ScreenplayPipelineError } from './screenplay-pipeline/contracts.mjs';
import { runProductionNoteDraftWorkers } from './screenplay-pipeline/production-note-draft-runner.mjs';
import { generateProductionNoteForAsset as generateNoteDefault } from './screenplay-pipeline/production-note-service.mjs';
import { admitScreenplaySchedulerProject, withScreenplayPoolCapacity } from './screenplay-pipeline/scheduler-state.mjs';

export const createScreenplayPipelineDeliveryService = ({
  supervisor = null,
  workspace,
  runProductionNoteTurn,
  reconcileProductionNoteTurn = async ({ threadId, turnId }) => ({
    status: 'outcome_unknown', threadId, turnId
  }),
  generateProductionNoteForAsset = generateNoteDefault,
  withAgentSession = null,
  readPrompt = null
} = {}) => {
  if (!supervisor || typeof supervisor.runAdmittedWork !== 'function'
    || !workspace || typeof workspace.sharedAssetsRoot !== 'string'
    || typeof runProductionNoteTurn !== 'function'
    || typeof reconcileProductionNoteTurn !== 'function'
    || typeof generateProductionNoteForAsset !== 'function'
    || (withAgentSession !== null && typeof withAgentSession !== 'function')
    || (readPrompt !== null && typeof readPrompt !== 'function')) {
    throw new TypeError('screenplay production note dependencies are invalid');
  }
  const readProductionNotePrompt = readPrompt ?? (() => readScreenplayAgentPrompt({
    sharedAssetsRoot: workspace.sharedAssetsRoot,
    task: 'production_note'
  }));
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

  const generateProductionNoteDraft = async ({
    projectId, operationId, approved, world, draftStore, initialNotesByAssetId = {}, retryOperationId = null
  } = {}) => {
    if (typeof projectId !== 'string' || !projectId
      || typeof operationId !== 'string' || !operationId) {
      throw new TypeError('projectId and operationId are required');
    }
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
    if (!draftStore || methods.some((name) => typeof draftStore[name] !== 'function')) {
      throw new TypeError('production note draft store is invalid');
    }
    if (typeof supervisor.recover === 'function') await supervisor.recover({ projectId });
    return supervisor.runAdmittedWork({ projectId, kind: 'production_notes_stage', key: 'production-notes', operationId },
      async ({ authorizeNewWork, authorizeCompletion, commit }) => {
        await authorizeCompletion();
        const draft = await commit(() => draftStore.initialize({ sourceSeal, assetIds: [...ids] }));
        if (retryOperationId) await commit(() => draftStore.grantRetries({ sourceSeal, operationId: retryOperationId }));
        for (const [assetId, productionNotes] of Object.entries(seedNotes)) {
          const entry = draft.document.entries.find((item) => item.assetId === assetId);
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

  return Object.freeze({ generateProductionNoteDraft });
};
