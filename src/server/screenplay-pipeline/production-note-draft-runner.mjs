import { isDeepStrictEqual } from 'node:util';
import { ScreenplayPipelineError } from './contracts.mjs';
import { productionNoteOutcomeUnknown, runProductionNoteWorkers } from './production-note-workers.mjs';
import { productionNotesFromResponse, projectProductionNoteWorkUnits } from './production-note-service.mjs';
import { readScreenplaySchedulerStatus } from './scheduler-state.mjs';

export const productionNoteAssetsWithDraft = (approvedAssets, currentDraft) => approvedAssets.map((asset) => {
  const entry = currentDraft?.document?.entries?.find(({ assetId }) => assetId === asset.assetId);
  return entry?.completed ? { ...asset, productionNotes: entry.productionNotes } : structuredClone(asset);
});

// Shared exact-dispatch lifecycle. Both editable drafts and formal publication
// use this runner; publication remains the caller's separate commit.
export async function runProductionNoteDraftWorkers({
  workspace, supervisor, projectId, operationId, approvedAssets, world, sourceSeal,
  draftStore, runWithAgentSession, authorizeStageNewWork, readProductionNotePrompt,
  runProductionNoteTurn, reconcileProductionNoteTurn, generateProductionNoteForAsset,
  initialNotesByAssetId = {}
}) {
    const approvedById = new Map(approvedAssets.map((asset) => [asset.assetId, asset]));
    const assetsWithDraftNotes = (currentDraft) => productionNoteAssetsWithDraft(approvedAssets, currentDraft);
    const draft = await draftStore.readCurrent();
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
            if (Object.hasOwn(initialNotesByAssetId, unit.assetId)) {
              // A saved manual note can finish this item only after its old
              // invocation is proved terminal; it never requires a new turn.
              await authorizeCompletion();
              await commit(() => draftStore.addProductionNotes({ sourceSeal, assetId: unit.assetId,
                productionNotes: initialNotesByAssetId[unit.assetId] }));
              return;
            }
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
    const completed = await draftStore.readCurrent();
    const assets = assetsWithDraftNotes(completed);
    if (assets.some((asset) => !asset.productionNotes?.trim())) {
      throw new ScreenplayPipelineError('PRODUCTION_NOTES_INCOMPLETE', '制作说明尚未全部生成');
    }
    return Object.freeze({ completed: true, assets });
}
