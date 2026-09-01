import assert from 'node:assert/strict';
import test from 'node:test';

import { HttpError, serviceHttpError } from '../src/server/server-http.mjs';
import { ScreenplayPipelineError } from '../src/server/screenplay-pipeline/contracts.mjs';
import { CurrentFormalAssetsError } from '../src/server/screenplay-pipeline/current-formal-assets.mjs';
import { createScreenplayPipelineDeliveryService } from '../src/server/screenplay-pipeline-delivery-service.mjs';

test('screenplay pipeline domain errors become stable public HTTP errors', () => {
  const conflict = serviceHttpError(new ScreenplayPipelineError(
    'IDENTITY_REVIEW_UNRESOLVED',
    '仍有待审核项',
  ));
  assert.ok(conflict instanceof HttpError);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.code, 'IDENTITY_REVIEW_UNRESOLVED');

  const unavailable = serviceHttpError(new ScreenplayPipelineError(
    'CODEX_RUNTIME_UNAVAILABLE',
    'Codex 不可用',
  ));
  assert.ok(unavailable instanceof HttpError);
  assert.equal(unavailable.status, 503);

  const formalConflict = serviceHttpError(new CurrentFormalAssetsError(
    'CURRENT_FORMAL_ASSETS_STALE',
    '正式资产已变化',
  ));
  assert.ok(formalConflict instanceof HttpError);
  assert.equal(formalConflict.status, 409);
});

test('delivery precondition failures retain their public code instead of becoming HTTP 500', async () => {
  const supervisor = {
    async generateWorldOverview() { return {}; },
    async getStatus() { return { run: { lifecycle: 'running', completion: null } }; },
    async reconcileExcelCompletion() {
      return { outcome: 'none', run: { lifecycle: 'running', completion: null } };
    },
    async reconcileExcelRepair() {
      return { outcome: 'none', run: { lifecycle: 'running', completion: null } };
    },
    async repairExcelCompletion({ completion, commitOperation }) {
      await commitOperation();
      return { lifecycle: 'completed', completion: structuredClone(completion) };
    },
    async runAdmittedWork(_identity, operation) {
      return operation({
        authorizeNewWork: async () => {},
        authorizeCompletion: async () => {},
        commit: async (commitOperation) => commitOperation(),
        complete: async () => ({ lifecycle: 'completed' })
      });
    }
  };
  const service = createScreenplayPipelineDeliveryService({
    supervisor,
    workspace: {
      sharedAssetsRoot: process.cwd(),
      async getProject(projectId) { return { projectId, projectRoot: process.cwd() }; }
    },
    runProductionNoteTurn: async () => ({ output: { productionNotes: '说明' }, toolCalls: [] }),
    readCurrentFormalAssets: async () => null,
    withdrawIncompleteCurrentFormalAssets: async () => null,
    writeCurrentFormalAssets: async () => null,
    generateProductionNoteForAsset: async () => null,
    createProductionNoteDraftStore: () => ({}),
    readApprovedAssetQueue: async () => null,
    readWorldOverview: async () => null,
    buildCurrentFormalWorkbook: async () => null
  });

  const excelError = await service.generateExcel({
    projectId: 'project-a', operationId: 'excel-precondition-http'
  }).then(() => null, (error) => error);
  const mappedExcel = serviceHttpError(excelError);
  assert.ok(excelError instanceof ScreenplayPipelineError);
  assert.ok(mappedExcel instanceof HttpError);
  assert.equal(mappedExcel.status, 409);
  assert.equal(mappedExcel.code, 'CURRENT_FORMAL_ASSETS_REQUIRED');

  const notesError = await service.generateProductionNotes({
    projectId: 'project-a', operationId: 'notes-precondition-http'
  }).then(() => null, (error) => error);
  const mappedNotes = serviceHttpError(notesError);
  assert.ok(notesError instanceof ScreenplayPipelineError);
  assert.ok(mappedNotes instanceof HttpError);
  assert.equal(mappedNotes.status, 409);
  assert.equal(mappedNotes.code, 'APPROVED_ASSET_QUEUE_REQUIRED');

  const workbookService = createScreenplayPipelineDeliveryService({
    supervisor,
    workspace: {
      sharedAssetsRoot: process.cwd(),
      async getProject(projectId) { return { projectId, projectRoot: process.cwd() }; }
    },
    runProductionNoteTurn: async () => ({ output: { productionNotes: '说明' }, toolCalls: [] }),
    readCurrentFormalAssets: async () => ({ document: { assets: [] }, sha256: 'a'.repeat(64) }),
    withdrawIncompleteCurrentFormalAssets: async () => null,
    writeCurrentFormalAssets: async () => null,
    generateProductionNoteForAsset: async () => null,
    createProductionNoteDraftStore: () => ({}),
    readApprovedAssetQueue: async () => null,
    readWorldOverview: async () => null,
    buildCurrentFormalWorkbook: async () => {
      throw new Error('现有最终 Excel 的角色表头异常，已停止覆盖以保护人工数据');
    }
  });
  const workbookError = await workbookService.generateExcel({
    projectId: 'project-a', operationId: 'excel-workbook-http'
  }).then(() => null, (error) => error);
  const mappedWorkbook = serviceHttpError(workbookError);
  assert.ok(workbookError instanceof ScreenplayPipelineError);
  assert.ok(mappedWorkbook instanceof HttpError);
  assert.equal(mappedWorkbook.status, 409);
  assert.equal(mappedWorkbook.code, 'SCREENPLAY_EXCEL_BUILD_FAILED');
  assert.equal(mappedWorkbook.message, '现有最终 Excel 的角色表头异常，已停止覆盖以保护人工数据');
});
