import { productionError, readProductionContent } from '../production-workbench-storage.mjs';

// The old public delivery workflow may still recover projects that never entered
// the workbench. Once editable production content exists, only the workbench can
// authorize generation and publish its reviewed result; a final seal is not that
// authorization. Internal generationTarget/draft methods bypass this entry only.
export async function assertLegacyProductionEntryAllowed(projectRoot) {
  if (await readProductionContent(projectRoot)) {
    throw productionError('PRODUCTION_WORKBENCH_REQUIRED',
      '该项目已使用出图队列检查编辑，请在工作台生成制作内容或锁定并导出资产表。');
  }
}
