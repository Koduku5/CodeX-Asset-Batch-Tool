import { fail } from './contracts.mjs';
import {
  admitScreenplayCall,
  assertScreenplayCallActive,
  completeScreenplayCall,
  recordScreenplayCallIdentity,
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
        const blocks = [];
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

  return Object.freeze({ runAdmittedWork });
};
