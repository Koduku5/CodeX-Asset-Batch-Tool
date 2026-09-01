import { fail } from './contracts.mjs';
import { readMergeBlocks } from './first-merge-block-state.mjs';
import {
  admitScreenplayCall,
  assertScreenplayCallActive,
  assertScreenplayRunWritable,
  completeScreenplayCall,
  reconcileCompletedScreenplayCompletionRepair,
  reconcileScreenplayCompletion,
  recordScreenplayCallIdentity,
  repairCompletedScreenplayCompletion,
  withScreenplayCallCommit,
  withScreenplayCallSettlement,
  withScreenplayNewWork
} from './run-control.mjs';
import { deregisterScreenplaySchedulerProject } from './scheduler-state.mjs';

export const createScreenplayAdmittedStageController = ({
  workspace,
  trackAdmittedWork,
  withFrozenProjectSource
}) => {
  const runAdmittedWork = async ({ projectId, kind, key, operationId } = {}, operation) => {
    if (typeof operation !== 'function') throw new TypeError('admitted work operation must be a function');
    return trackAdmittedWork(projectId, withFrozenProjectSource(
      projectId,
      async ({ project, document }) => {
        const blocks = await readMergeBlocks(project.projectRoot, document);
        const admission = await admitScreenplayCall(project.projectRoot, document, blocks, {
          kind, key, operationId
        });
        let completed = false;
        const controls = Object.freeze({
          projectRoot: project.projectRoot,
          document,
          runFence: structuredClone(admission.runFence),
          authorizeNewWork: (newWorkOperation) => (
            typeof newWorkOperation === 'function'
              ? withScreenplayNewWork(
                  project.projectRoot, document, blocks, admission, newWorkOperation
                )
              : assertScreenplayCallActive(
                  project.projectRoot, document, blocks, admission, { newWork: true }
                )
          ),
          authorizeCompletion: () => assertScreenplayCallActive(
            project.projectRoot, document, blocks, admission
          ),
          commit: (commitOperation) => withScreenplayCallCommit(
            project.projectRoot, document, blocks, admission, commitOperation
          ),
          complete: async ({
            operationId: completionOperationId,
            completion,
            commitOperation = null
          }) => {
            if (kind !== 'excel') {
              fail('SCREENPLAY_RUN_COMPLETION_INVALID', '只有 Excel 调用可以完成剧本 run');
            }
            const run = await completeScreenplayCall(
              project.projectRoot,
              document,
              blocks,
              admission,
              completionOperationId,
              completion,
              commitOperation
            );
            completed = true;
            await deregisterScreenplaySchedulerProject(workspace.workspaceRoot, projectId);
            return run;
          },
          recordInvocationIdentity: (identity) => recordScreenplayCallIdentity(
            project.projectRoot, document, blocks, admission, identity
          )
        });
        return withScreenplayCallSettlement(
          project.projectRoot,
          document,
          blocks,
          admission,
          async () => {
            const result = await operation(controls);
            if (!completed) await controls.authorizeCompletion();
            return result;
          }
        );
      }
    ));
  };

  const reconcileExcelRepair = async ({ projectId, reconcileCompletion } = {}) => {
    if (typeof reconcileCompletion !== 'function') {
      throw new TypeError('Excel terminal repair reconciliation must be a function');
    }
    return trackAdmittedWork(projectId, withFrozenProjectSource(
      projectId,
      async ({ project, document }) => {
        const blocks = await readMergeBlocks(project.projectRoot, document);
        return reconcileCompletedScreenplayCompletionRepair(
          project.projectRoot,
          document,
          blocks,
          reconcileCompletion
        );
      }
    ));
  };

  const repairExcelCompletion = async ({
    projectId,
    operationId,
    expectedCompletion,
    completion,
    commitOperation
  } = {}) => trackAdmittedWork(projectId, withFrozenProjectSource(
    projectId,
    async ({ project, document }) => {
      const blocks = await readMergeBlocks(project.projectRoot, document);
      return repairCompletedScreenplayCompletion(
        project.projectRoot,
        document,
        blocks,
        { requestOperationId: operationId, expectedCompletion, completion, commitOperation }
      );
    }
  ));

  const reconcileExcelCompletion = async ({ projectId, reconcileCompletion } = {}) => {
    if (typeof reconcileCompletion !== 'function') {
      throw new TypeError('Excel completion reconciliation must be a function');
    }
    const reconciliation = await trackAdmittedWork(projectId, withFrozenProjectSource(
      projectId,
      async ({ project, document }) => {
        const blocks = await readMergeBlocks(project.projectRoot, document);
        return reconcileScreenplayCompletion(
          project.projectRoot,
          document,
          blocks,
          reconcileCompletion
        );
      }
    ));
    if (reconciliation.outcome === 'committed') {
      await deregisterScreenplaySchedulerProject(workspace.workspaceRoot, projectId);
    }
    return reconciliation;
  };

  const assertWritable = async ({ projectId } = {}) => withFrozenProjectSource(
    projectId,
    async ({ project, document }) => {
      const blocks = await readMergeBlocks(project.projectRoot, document);
      await assertScreenplayRunWritable(project.projectRoot, document, blocks);
      return Object.freeze({ writable: true });
    }
  );

  return Object.freeze({
    runAdmittedWork,
    reconcileExcelRepair,
    repairExcelCompletion,
    reconcileExcelCompletion,
    assertWritable
  });
};
