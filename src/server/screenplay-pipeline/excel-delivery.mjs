import { isDeepStrictEqual } from 'node:util';
import { ScreenplayPipelineError } from './contracts.mjs';
import { assertLegacyProductionEntryAllowed } from './legacy-production-entry-guard.mjs';

export const createScreenplayExcelDelivery = ({
  supervisor,
  workspace,
  withWorkbookRepairAdmission,
  reconcileCurrentFormalWorkbookCompletion,
  buildCurrentFormalWorkbook,
  readCurrentFormalAssets,
  normalizeWorkbookFailure,
  validateStageInput
}) => async function generateExcel({ projectId, operationId } = {}) {
  validateStageInput({ projectId, operationId });
  await assertLegacyProductionEntryAllowed((await workspace.getProject(projectId)).projectRoot);
  const existingStatus = await supervisor.getStatus({ projectId });
  if (existingStatus.run?.lifecycle === 'completed') {
    return withWorkbookRepairAdmission(projectId, async () => {
      const guardedStatus = await supervisor.getStatus({ projectId });
      if (guardedStatus.run?.lifecycle !== 'completed') {
        throw new ScreenplayPipelineError(
          'SCREENPLAY_RUN_NOT_COMPLETED',
          '最终 Excel 修复 admission 不属于已完成剧本 run'
        );
      }
      const project = await workspace.getProject(projectId);
      let repairRecovery;
      try {
        repairRecovery = await supervisor.reconcileExcelRepair({
          projectId,
          reconcileCompletion: (completion) => reconcileCurrentFormalWorkbookCompletion({
            projectRoot: project.projectRoot,
            completion
          })
        });
      } catch (error) {
        throw normalizeWorkbookFailure(error, 'SCREENPLAY_EXCEL_RECOVERY_FAILED', '最终 Excel 修复事务恢复失败');
      }
      if (repairRecovery.outcome === 'committed') {
        return Object.freeze({
          completed: true,
          projectId,
          assetCount: repairRecovery.run.completion.assetCount,
          workbookSha256: repairRecovery.run.completion.workbookSha256
        });
      }
      const currentCompletion = repairRecovery.run?.lifecycle === 'completed'
        ? repairRecovery.run.completion
        : guardedStatus.run.completion;
      let reconciliation;
      try {
        reconciliation = await reconcileCurrentFormalWorkbookCompletion({
          projectRoot: project.projectRoot,
          completion: currentCompletion
        });
      } catch (error) {
        throw normalizeWorkbookFailure(error, 'SCREENPLAY_EXCEL_RECOVERY_FAILED', '最终 Excel 完整性验证失败');
      }
      if (reconciliation !== 'committed') {
        let repaired;
        let committedCompletion = null;
        try {
          repaired = await buildCurrentFormalWorkbook({
            projectRoot: project.projectRoot,
            expectedCompletion: currentCompletion,
            commit: async (commitOperation, completion) => {
              const run = await supervisor.repairExcelCompletion({
                projectId,
                operationId,
                expectedCompletion: currentCompletion,
                completion,
                commitOperation
              });
              if (!isDeepStrictEqual(run.completion, completion)) {
                throw new ScreenplayPipelineError(
                  'SCREENPLAY_EXCEL_COMPLETION_CONTRACT_INVALID',
                  'Excel 修复器未在同一完成临界区提交新的交付凭证'
                );
              }
              committedCompletion = structuredClone(completion);
            }
          });
        } catch (error) {
          throw normalizeWorkbookFailure(error, 'SCREENPLAY_EXCEL_REPAIR_FAILED', '最终 Excel 修复失败');
        }
        const completion = Object.freeze({
          assetCount: repaired.assetCount,
          formalAssetsSha256: repaired.formalAssetsSha256,
          worldOverviewSha256: repaired.worldOverviewSha256,
          workbookSha256: repaired.workbookSha256
        });
        if (!isDeepStrictEqual(committedCompletion, completion)) {
          throw new ScreenplayPipelineError(
            'SCREENPLAY_EXCEL_COMPLETION_CONTRACT_INVALID',
            'Excel 修复器未持久化当前工作簿的完整交付凭证'
          );
        }
        return Object.freeze({
          completed: true,
          projectId,
          assetCount: repaired.assetCount,
          workbookSha256: repaired.workbookSha256 ?? null
        });
      }
      return Object.freeze({
        completed: true,
        projectId,
        assetCount: currentCompletion.assetCount,
        workbookSha256: currentCompletion.workbookSha256
      });
    });
  }
  let recovered;
  try {
    recovered = await supervisor.reconcileExcelCompletion({
      projectId,
      reconcileCompletion: async (completion) => {
        const project = await workspace.getProject(projectId);
        return reconcileCurrentFormalWorkbookCompletion({
          projectRoot: project.projectRoot,
          completion
        });
      }
    });
  } catch (error) {
    throw normalizeWorkbookFailure(error, 'SCREENPLAY_EXCEL_RECOVERY_FAILED', '最终 Excel 交付事务恢复失败');
  }
  if (recovered.outcome === 'committed') {
    return Object.freeze({
      completed: true,
      projectId,
      assetCount: recovered.run.completion.assetCount,
      workbookSha256: recovered.run.completion.workbookSha256
    });
  }
  try {
    return await supervisor.runAdmittedWork({
      projectId, kind: 'excel', key: 'excel', operationId
    }, async ({ authorizeNewWork, authorizeCompletion, complete }) => {
      await authorizeNewWork();
      const project = await workspace.getProject(projectId);
      const formal = await readCurrentFormalAssets(project.projectRoot);
      if (formal === null) {
        throw new ScreenplayPipelineError(
          'CURRENT_FORMAL_ASSETS_REQUIRED', '当前正式资产尚未生成，不能生成 Excel'
        );
      }
      let committedCompletion = null;
      let workbook;
      try {
        workbook = await buildCurrentFormalWorkbook({
          projectRoot: project.projectRoot,
          authorizeCompletion,
          commit: async (commitOperation, completion) => {
            await complete({
              operationId: `${operationId}:complete`,
              completion,
              commitOperation
            });
            committedCompletion = structuredClone(completion);
          }
        });
      } catch (error) {
        throw normalizeWorkbookFailure(error, 'SCREENPLAY_EXCEL_BUILD_FAILED', '最终 Excel 生成失败');
      }
      const completion = Object.freeze({
        assetCount: workbook.assetCount,
        formalAssetsSha256: workbook.formalAssetsSha256,
        worldOverviewSha256: workbook.worldOverviewSha256,
        workbookSha256: workbook.workbookSha256
      });
      if (!isDeepStrictEqual(committedCompletion, completion)) {
        throw new ScreenplayPipelineError(
          'SCREENPLAY_EXCEL_COMPLETION_CONTRACT_INVALID',
          'Excel 构建器未在同一完成临界区提交交付凭证'
        );
      }
      return Object.freeze({
        completed: true,
        projectId,
        assetCount: workbook.assetCount,
        workbookSha256: workbook.workbookSha256 ?? null
      });
    });
  } catch (error) {
    if (error?.code !== 'SCREENPLAY_RUN_COMPLETED') throw error;
    const completedStatus = await supervisor.getStatus({ projectId });
    if (completedStatus.run?.lifecycle !== 'completed') throw error;
    return generateExcel({ projectId, operationId });
  }
};
