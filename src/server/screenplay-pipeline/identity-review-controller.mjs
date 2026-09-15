import { fail } from './contracts.mjs';
import { setDirectoryProtagonists } from './directory-importance-service.mjs';
import { assertReviewIsMutable } from './identity-review-guards.mjs';
import { readSeriesChoices, validateSeriesIdentity } from './series-run.mjs';
import {
  applyIdentityReviewCommand,
  sealIdentityReview,
  startIdentityReview,
  undoIdentityReview
} from './identity-review-service.mjs';
import {
  admitScreenplayCall,
  withScreenplayCallCommit,
  withScreenplayCallSettlement
} from './run-control.mjs';
import { invalidateProductionWorkbenchStatus } from '../production-workbench-status.mjs';

export const createScreenplayIdentityReviewController = ({
  withFrozenProjectSource,
  trackAdmittedWork,
  reviewMaybeFault,
  sealMaybeFault,
  afterSeal = async () => {},
  beforeSeal = async () => {},
  withSeal = (_project, operation) => operation(),
  refreshSeries = async () => {},
  projectWorkbenchChangeSet = async () => null
}) => {
  const runReviewMutation = async ({ projectId, operationId = null }, operation) => {
    if (typeof operation !== 'function') throw new TypeError('review operation must be a function');
    return trackAdmittedWork(projectId, withFrozenProjectSource(
      projectId,
      async ({ project, document }) => {
        const blocks = [];
        const effectiveOperationId = operationId ?? `review-start-${document.sourceFingerprint}`;
        const admission = await admitScreenplayCall(project.projectRoot, document, blocks, {
          kind: 'review', key: 'identity', operationId: effectiveOperationId
        });
        return withScreenplayCallSettlement(
          project.projectRoot,
          document,
          blocks,
          admission,
          () => withScreenplayCallCommit(
            project.projectRoot,
            document,
            blocks,
            admission,
            async () => {
              await invalidateProductionWorkbenchStatus(project.projectRoot);
              const result = await operation({ project, document });
              return result?.draft ? { ...result, seriesChoices: await readSeriesChoices(project) } : result;
            }
          )
        );
      }
    ));
  };

  const startReview = async ({ projectId } = {}) => (
    runReviewMutation({ projectId }, ({ project, document }) => startIdentityReview({
      projectRoot: project.projectRoot,
      document,
      maybeFault: reviewMaybeFault ?? undefined
    }))
  );

  const applyReviewCommand = async ({
    projectId, sourceRevision, operationId, command
  } = {}) => runReviewMutation({ projectId, operationId }, async ({ project, document }) => {
    if (command?.type === 'set_protagonists') {
      await assertReviewIsMutable(project.projectRoot, document);
      await setDirectoryProtagonists({ projectRoot: project.projectRoot, projectId: project.projectId, document, selectedEntityIds: command.selectedEntityIds,
        expectedRevision: command.expectedRevision, operationId });
      return startIdentityReview({ projectRoot: project.projectRoot, document });
    }
    if (command?.type === 'refresh_series' && Object.keys(command).length === 1) {
      await refreshSeries(project);
      return startIdentityReview({ projectRoot: project.projectRoot, document });
    }
    if (command?.type === 'set_identity') await validateSeriesIdentity(project, command.identity);
    const result = await applyIdentityReviewCommand({
      projectRoot: project.projectRoot,
      document,
      sourceRevision,
      operationId,
      command,
      maybeFault: reviewMaybeFault ?? undefined
    });
    let workbenchChangeSet = null;
    try { workbenchChangeSet = await projectWorkbenchChangeSet(project, result); } catch { /* review commit remains authoritative */ }
    return { ...result, workbenchChangeSet };
  });

  const undoReview = async ({
    projectId, sourceRevision, operationId
  } = {}) => runReviewMutation({ projectId, operationId }, async ({ project, document }) => {
    const result = await undoIdentityReview({
      projectRoot: project.projectRoot,
      document,
      sourceRevision,
      operationId,
      maybeFault: reviewMaybeFault ?? undefined
    });
    let workbenchChangeSet = null;
    try { workbenchChangeSet = await projectWorkbenchChangeSet(project, result); } catch { /* review commit remains authoritative */ }
    return { ...result, workbenchChangeSet };
  });

  const sealReview = async (request = {}) => {
    const allowed = ['operationId', 'projectId', 'sourceRevision'];
    if (!request || typeof request !== 'object' || Array.isArray(request)
      || Object.keys(request).sort().join('\0') !== allowed.sort().join('\0')) {
      fail('IDENTITY_SEAL_ID_AUTHORITY_VIOLATION', '正式 ID 只能由宿主在 seal commit 边界分配');
    }
    const { projectId, sourceRevision, operationId } = request;
    return runReviewMutation({ projectId, operationId }, async ({ project, document }) => withSeal(project, async () => {
      await beforeSeal(project, sourceRevision);
      const result = await sealIdentityReview({
        project,
        projectRoot: project.projectRoot,
        document,
        sourceRevision,
        operationId,
        reviewMaybeFault: reviewMaybeFault ?? undefined,
        sealMaybeFault: sealMaybeFault ?? undefined
      });
      await afterSeal({ project, document });
      return result;
    }));
  };

  return Object.freeze({ startReview, applyReviewCommand, undoReview, sealReview });
};
