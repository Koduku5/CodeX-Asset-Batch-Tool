import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import {
  formalAssetsDocumentBySheet,
  readCurrentFormalAssetsFile
} from '../formal-assets-contract.mjs';
import { loadArtifactTool } from '../load_artifact_tool.mjs';
import {
  acquirePipelineLock,
  assertExcelCellValue,
  assertSafeOutputPath,
  readJsonFile,
  readStableFileSnapshot,
  releasePipelineLock
} from '../pipeline_runtime.mjs';
import { currentScreenplayStoragePaths } from '../project-storage-layout.mjs';
import { assertProductionPublicationReady } from '../production-publication-guard.mjs';
import { IMPORTANCE_HEADERS, importanceWorkbookCells } from '../asset-importance.mjs';
import { IDENTITY_HEADERS, IDENTITY_COLUMN_WIDTHS, readWorkbookIdentity, assertWorkbookIdentityUnchanged } from './identity-columns.mjs';
import {
  commitPreparedWorkbookDelivery,
  prepareWorkbookDelivery,
  recoverWorkbookDelivery
} from './delivery-transaction.mjs';
import {
  createWorkbookScopeReceipt,
  parseWorkbookScopeReceipt
} from './scope-receipt.mjs';

const SHEET_SPECS = Object.freeze([
  Object.freeze({ sheetName: '角色', tableName: 'CharacterAssets' }),
  Object.freeze({ sheetName: '生物', tableName: 'CreatureAssets' }),
  Object.freeze({ sheetName: '群演', tableName: 'ExtraAssets' }),
  Object.freeze({ sheetName: '场景', tableName: 'SceneAssets' }),
  Object.freeze({ sheetName: '道具', tableName: 'PropAssets' })
]);
const DELIVERY_SHEET_NAMES = Object.freeze([
  '剧本解析', ...SHEET_SPECS.map(({ sheetName }) => sheetName)
]);
const CORE_HEADERS = Object.freeze(['资产ID', '资产名称', '制作说明', '剧本设定', ...IMPORTANCE_HEADERS]);
const CORE_COLUMN_WIDTHS = Object.freeze([20, 24, 54, 64, 14, 20, 54, 42, 32]);
const MAX_WORLD_OVERVIEW_BYTES = 5 * 1024 * 1024;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

const cleanText = (value) => typeof value === 'string' ? value.normalize('NFC').trim() : '';
const cellHasValue = (value) => value !== null && value !== undefined
  && (typeof value !== 'string' || Boolean(value.trim()));
const columnName = (zeroBasedIndex) => {
  let current = zeroBasedIndex + 1;
  let output = '';
  while (current > 0) {
    current -= 1;
    output = String.fromCharCode(65 + (current % 26)) + output;
    current = Math.floor(current / 26);
  }
  return output;
};
const snapshotsMatch = (left, right) => left.exists === right.exists
  && (!left.exists || (left.size === right.size && left.sha256 === right.sha256));
const completionIsValid = (value) => value !== null
  && typeof value === 'object'
  && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [
    'assetCount', 'formalAssetsSha256', 'workbookSha256', 'worldOverviewSha256'
  ].sort().join('\0')
  && Number.isSafeInteger(value.assetCount)
  && value.assetCount >= 0
  && [
    value.formalAssetsSha256,
    value.workbookSha256,
    value.worldOverviewSha256
  ].every((fingerprint) => SHA256_PATTERN.test(fingerprint ?? ''));

const readWorldOverview = async (target) => {
  const before = await readStableFileSnapshot(target);
  if (!before.exists || before.size < 1 || before.size > MAX_WORLD_OVERVIEW_BYTES) {
    throw new Error('世界观总览不存在、为空或超过 5 MiB 上限');
  }
  let value;
  try {
    value = JSON.parse((await fs.readFile(target, 'utf8')).replace(/^\uFEFF/u, ''));
  } catch (cause) {
    throw new Error('世界观总览不是有效 JSON', { cause });
  }
  const after = await readStableFileSnapshot(target);
  if (!snapshotsMatch(before, after)) throw new Error('世界观总览在读取期间发生变化');
  const genre = cleanText(value?.genre);
  const content = cleanText(value?.content);
  if (!genre || !content) throw new Error('世界观总览必须包含非空题材和正文');
  return Object.freeze({ genre, content, sha256: before.sha256 });
};

const assertReadyFormalAssets = (document) => {
  const missing = document.assets.filter(({ productionNotes }) => !cleanText(productionNotes));
  if (missing.length) {
    throw new Error(`仍有 ${missing.length} 个正式资产缺少制作说明，禁止生成最终 Excel`);
  }
};

const outputHeadersFor = (withIdentity = false) => [...CORE_HEADERS, ...(withIdentity ? IDENTITY_HEADERS : [])];
const assetRow = (asset) => [
  asset.assetId,
  asset.assetName,
  asset.productionNotes,
  cleanText(asset.scriptSetting) || '无明确设定',
  ...importanceWorkbookCells(asset.importance)
];

const validateExistingWorkbook = async ({ FileBlob, SpreadsheetFile, workbookPath, specs, withIdentity }) => {
  const workbook = await SpreadsheetFile.importXlsx(await FileBlob.load(workbookPath));
  const actualSheetNames = workbook.worksheets.items.map(({ name }) => name);
  if (JSON.stringify(actualSheetNames) !== JSON.stringify(DELIVERY_SHEET_NAMES)) {
    throw new Error(`现有最终 Excel 的 Sheet 结构异常，应依次为：${DELIVERY_SHEET_NAMES.join('、')}`);
  }
  const analysisHeaders = (workbook.worksheets.getItem('剧本解析').getUsedRange(true)?.values?.[0] ?? [])
    .map((value) => cleanText(String(value ?? '')));
  if (JSON.stringify(analysisHeaders) !== JSON.stringify(['解析项', '内容'])) {
    throw new Error('现有最终 Excel 的 剧本解析 表头异常，已停止覆盖以保护人工数据');
  }
  for (const spec of specs) {
    const headers = outputHeadersFor(withIdentity);
    const rows = workbook.worksheets.getItem(spec.sheetName).getUsedRange(true)?.values ?? [];
    const actualHeaders = (rows[0] ?? []).map((value) => cleanText(String(value ?? '')));
    if (JSON.stringify(actualHeaders) !== JSON.stringify(headers)
      && !(withIdentity && JSON.stringify(actualHeaders) === JSON.stringify(CORE_HEADERS))) {
      throw new Error(`现有最终 Excel 的 ${spec.sheetName} 表头异常，已停止覆盖以保护人工数据`);
    }
    const expectedColumnCount = actualHeaders.length;
    const seenAssetIds = new Set();
    if (rows.some((row) => (row ?? []).slice(expectedColumnCount).some(cellHasValue))) {
      throw new Error(`现有最终 Excel 的 ${spec.sheetName} 含已知表头之外的人工列，已停止覆盖`);
    }
    for (let rowIndex = 1; rowIndex < rows.length; rowIndex += 1) {
      const row = rows[rowIndex] ?? [];
      const assetId = cleanText(row[0]);
      const hasContent = row.some(cellHasValue);
      if (!hasContent) continue;
      if (!assetId) throw new Error(`现有最终 Excel ${spec.sheetName}!A${rowIndex + 1} 缺少资产ID`);
      if (seenAssetIds.has(assetId)) {
        throw new Error(`现有最终 Excel ${spec.sheetName} 存在重复资产ID：${assetId}`);
      }
      seenAssetIds.add(assetId);
    }
  }
};

const formatSheet = ({ sheet, headers, rows, tableName, columnWidths }) => {
  const lastColumn = columnName(headers.length - 1);
  const bodyRows = rows.length ? rows : [Array.from({ length: headers.length }, () => null)];
  const lastRow = bodyRows.length + 1;
  sheet.getRange(`A1:${lastColumn}${lastRow}`).values = [headers, ...bodyRows];
  sheet.freezePanes.freezeRows(1);
  sheet.showGridLines = false;
  const headerRange = sheet.getRange(`A1:${lastColumn}1`);
  headerRange.format = {
    fill: '#1F4E79',
    font: { name: 'Microsoft YaHei', size: 11, bold: true, color: '#FFFFFF' },
    horizontalAlignment: 'center', verticalAlignment: 'center', wrapText: false,
    borders: { preset: 'all', style: 'thin', color: '#4F81BD' }
  };
  headerRange.format.rowHeight = 30;
  if (rows.length) {
    const bodyRange = sheet.getRange(`A2:${lastColumn}${lastRow}`);
    bodyRange.format = {
      font: { name: 'Microsoft YaHei', size: 11 },
      horizontalAlignment: 'center', verticalAlignment: 'center', wrapText: true
    };
    rows.forEach((row, rowIndex) => {
      const estimatedLines = Math.max(...row.map((value, columnIndex) => {
        const textLength = String(value ?? '').length;
        const estimatedCharactersPerLine = Math.max(8, Math.floor(columnWidths[columnIndex] * 0.72));
        return Math.max(1, Math.ceil(textLength / estimatedCharactersPerLine));
      }));
      sheet.getRange(`A${rowIndex + 2}:${lastColumn}${rowIndex + 2}`).format.rowHeight = Math.min(
        180,
        Math.max(36, estimatedLines * 18 + 12)
      );
    });
  }
  columnWidths.forEach((width, index) => {
    const column = columnName(index);
    sheet.getRange(`${column}1:${column}${lastRow}`).format.columnWidth = width;
  });
  const table = sheet.tables.add(`A1:${lastColumn}${lastRow}`, true, tableName);
  table.style = 'TableStyleMedium2';
  table.showFilterButton = true;
};

const createWorkbook = async ({ document, world, identity }) => {
  const { Workbook, SpreadsheetFile } = await loadArtifactTool();
  const workbook = Workbook.create();
  const analysis = workbook.worksheets.add('剧本解析');
  formatSheet({
    sheet: analysis,
    headers: ['解析项', '内容'],
    rows: [['题材', world.genre], ['世界观总览', world.content]],
    tableName: 'ScriptAnalysis',
    columnWidths: [22, 90]
  });
  analysis.getRange('B2:B3').format = {
    font: { name: 'Microsoft YaHei', size: 11 },
    horizontalAlignment: 'left', verticalAlignment: 'top', wrapText: true
  };
  const bySheet = formalAssetsDocumentBySheet(document);
  for (const spec of SHEET_SPECS) {
    const withIdentity = identity.cells.size > 0;
    const headers = outputHeadersFor(withIdentity);
    const rows = bySheet.get(spec.sheetName).map((asset, rowIndex) => [...assetRow(asset),
      ...(withIdentity ? identity.cells.get(asset.assetId) ?? IDENTITY_HEADERS.map(() => '') : [])]
      .map((value, columnIndex) => assertExcelCellValue(
      value,
      `${spec.sheetName}!${columnName(columnIndex)}${rowIndex + 2}`
      )));
    const sheet = workbook.worksheets.add(spec.sheetName);
    formatSheet({
      sheet,
      headers,
      rows,
      tableName: spec.tableName,
      columnWidths: [...CORE_COLUMN_WIDTHS, ...(withIdentity ? IDENTITY_COLUMN_WIDTHS : [])]
    });
  }
  return Object.freeze({ workbook, SpreadsheetFile });
};

// Render a reviewed immutable snapshot before changing any current production
// file. The caller owns publication; formatting is shared with the old builder.
export const renderReviewedWorkbook = async ({ document, world, identity, target }) => {
  assertReadyFormalAssets(document);
  const { workbook, SpreadsheetFile } = await createWorkbook({ document, world, identity });
  const output = await SpreadsheetFile.exportXlsx(workbook);
  await output.save(target);
};

const backupExistingWorkbook = async ({ projectRoot, workbookPath, expectedSnapshot }) => {
  const backupRoot = path.join(projectRoot, '备份');
  await assertSafeOutputPath(projectRoot, backupRoot);
  await fs.mkdir(backupRoot, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/gu, '-');
  const backupPath = path.join(backupRoot, `剧本资产制表_${timestamp}_${randomUUID()}.xlsx`);
  await assertSafeOutputPath(backupRoot, backupPath);
  await fs.copyFile(workbookPath, backupPath, fsConstants.COPYFILE_EXCL);
  const [source, backup] = await Promise.all([
    readStableFileSnapshot(workbookPath),
    readStableFileSnapshot(backupPath)
  ]);
  if (!snapshotsMatch(source, expectedSnapshot) || !snapshotsMatch(backup, expectedSnapshot)) {
    await fs.rm(backupPath, { force: true }).catch(() => {});
    throw new Error('现有最终 Excel 备份校验失败，已停止覆盖');
  }
  return backupPath;
};

export const reconcileCurrentFormalWorkbookCompletion = async ({
  projectRoot,
  completion
} = {}) => {
  if (typeof projectRoot !== 'string' || !projectRoot.trim() || !completionIsValid(completion)) {
    throw new TypeError('projectRoot and completion must identify a valid workbook delivery');
  }
  const root = path.resolve(projectRoot);
  const cacheRoot = path.join(root, 'cache', 'screenplay');
  const storage = currentScreenplayStoragePaths(cacheRoot);
  const workbookPath = path.join(root, '输出', '剧本资产制表.xlsx');
  const lock = await acquirePipelineLock(storage.pipelineLock, {
    kind: 'workbook_build', key: 'current-formal', leaseMode: 'transient'
  });
  try {
    await Promise.all([
      assertSafeOutputPath(root, workbookPath),
      assertSafeOutputPath(root, storage.workbookScope),
      assertSafeOutputPath(root, storage.workbookDeliveryTransaction)
    ]);
    await recoverWorkbookDelivery({
      journalPath: storage.workbookDeliveryTransaction,
      workbookPath,
      receiptPath: storage.workbookScope
    });
    const [formal, world, workbook, rawReceipt] = await Promise.all([
      readCurrentFormalAssetsFile(storage.formalAssets, { optional: false }),
      readWorldOverview(storage.worldOverview),
      readStableFileSnapshot(workbookPath),
      readJsonFile(storage.workbookScope, {
        fallback: null,
        label: '资产表范围记录'
      })
    ]);
    if (!workbook.exists || rawReceipt === null) return 'aborted';
    const receipt = parseWorkbookScopeReceipt(rawReceipt);
    return formal.document.assets.length === completion.assetCount
      && formal.sha256 === completion.formalAssetsSha256
      && world.sha256 === completion.worldOverviewSha256
      && workbook.sha256 === completion.workbookSha256
      && receipt.mode === 'full'
      && receipt.sourceFingerprint === completion.formalAssetsSha256
      && receipt.validationFingerprint === completion.worldOverviewSha256
      && receipt.workbookSha256 === completion.workbookSha256
      ? 'committed'
      : 'aborted';
  } finally {
    await releasePipelineLock(storage.pipelineLock, {
      kind: 'workbook_build', key: 'current-formal', token: lock.token
    });
  }
};

export const buildCurrentFormalWorkbook = async ({
  projectRoot,
  expectedCompletion = null,
  authorizeCompletion = async () => {},
  deliveryMaybeFault = async () => {},
  commit = async (operation) => {
    await authorizeCompletion();
    return operation();
  }
} = {}) => {
  if (typeof projectRoot !== 'string' || !projectRoot.trim()
    || !(expectedCompletion === null || completionIsValid(expectedCompletion))
    || typeof authorizeCompletion !== 'function'
    || typeof deliveryMaybeFault !== 'function'
    || typeof commit !== 'function') {
    throw new TypeError('projectRoot must be a non-empty path');
  }
  const root = path.resolve(projectRoot);
  await assertProductionPublicationReady(root);
  const cacheRoot = path.join(root, 'cache', 'screenplay');
  const storage = currentScreenplayStoragePaths(cacheRoot);
  const workbookPath = path.join(root, '输出', '剧本资产制表.xlsx');
  const outputRoot = path.dirname(workbookPath);
  const lock = await acquirePipelineLock(storage.pipelineLock, {
    kind: 'workbook_build', key: 'current-formal', leaseMode: 'transient'
  });
  let tempPath = null;
  try {
    await Promise.all([
      assertSafeOutputPath(root, workbookPath),
      assertSafeOutputPath(root, storage.workbookScope),
      assertSafeOutputPath(root, storage.workbookDeliveryTransaction)
    ]);
    await recoverWorkbookDelivery({
      journalPath: storage.workbookDeliveryTransaction,
      workbookPath,
      receiptPath: storage.workbookScope
    });
    const [formal, world, existingWorkbookSnapshot] = await Promise.all([
      readCurrentFormalAssetsFile(storage.formalAssets, { optional: false }),
      readWorldOverview(storage.worldOverview),
      readStableFileSnapshot(workbookPath)
    ]);
    if (expectedCompletion !== null && (
      formal.document.assets.length !== expectedCompletion.assetCount
      || formal.sha256 !== expectedCompletion.formalAssetsSha256
      || world.sha256 !== expectedCompletion.worldOverviewSha256
    )) {
      throw new Error('已完成剧本 run 的正式资产或世界观发生变化，禁止修复最终 Excel');
    }
    assertReadyFormalAssets(formal.document);
    const identity = await readWorkbookIdentity({ projectRoot: root, document: formal.document });
    const artifactTool = await loadArtifactTool();
    if (existingWorkbookSnapshot.exists) {
      await validateExistingWorkbook({ ...artifactTool, workbookPath, specs: SHEET_SPECS, withIdentity: identity.cells.size > 0 });
    }
    if (existingWorkbookSnapshot.exists) {
      const afterRead = await readStableFileSnapshot(workbookPath);
      if (!snapshotsMatch(existingWorkbookSnapshot, afterRead)) {
        throw new Error('现有最终 Excel 在读取期间发生变化，已停止覆盖');
      }
    }
    const { workbook, SpreadsheetFile } = await createWorkbook({
      document: formal.document, world, identity
    });
    await fs.mkdir(outputRoot, { recursive: true });
    await assertSafeOutputPath(root, outputRoot, { targetMayBeMissing: false });
    const output = await SpreadsheetFile.exportXlsx(workbook);
    tempPath = `${workbookPath}.${process.pid}.${randomUUID()}.tmp`;
    await assertSafeOutputPath(outputRoot, tempPath);
    const handle = await fs.open(tempPath, 'wx', 0o600);
    try {
      await handle.writeFile(output.data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    const [formalAfter, worldAfter, outputAfter] = await Promise.all([
      readCurrentFormalAssetsFile(storage.formalAssets, { optional: false }),
      readWorldOverview(storage.worldOverview),
      readStableFileSnapshot(workbookPath)
    ]);
    if (formalAfter.sha256 !== formal.sha256 || worldAfter.sha256 !== world.sha256) {
      throw new Error('正式资产或世界观在最终 Excel 生成期间发生变化，已停止交付');
    }
    await assertWorkbookIdentityUnchanged(identity);
    if (!snapshotsMatch(existingWorkbookSnapshot, outputAfter)) {
      throw new Error('现有最终 Excel 在生成期间发生变化，已停止覆盖');
    }
    const tempSnapshot = await readStableFileSnapshot(tempPath);
    if (!tempSnapshot.exists) throw new Error('最终 Excel 临时文件写入失败');
    let backupPath = null;
    if (existingWorkbookSnapshot.exists) {
      backupPath = await backupExistingWorkbook({
        projectRoot: root, workbookPath, expectedSnapshot: existingWorkbookSnapshot
      });
    }
    const receipt = createWorkbookScopeReceipt({
      scope: null,
      sourceFingerprint: formal.sha256,
      validationFingerprint: world.sha256,
      workbookSha256: tempSnapshot.sha256
    });
    const completion = Object.freeze({
      assetCount: formal.document.assets.length,
      formalAssetsSha256: formal.sha256,
      worldOverviewSha256: world.sha256,
      workbookSha256: tempSnapshot.sha256
    });
    await commit(async () => {
      await assertWorkbookIdentityUnchanged(identity);
      const prepared = await prepareWorkbookDelivery({
        journalPath: storage.workbookDeliveryTransaction,
        tempWorkbookPath: tempPath,
        workbookPath,
        receiptPath: storage.workbookScope,
        nextReceipt: receipt,
        expectedPreviousWorkbookSnapshot: existingWorkbookSnapshot
      });
      await commitPreparedWorkbookDelivery({
        journalPath: storage.workbookDeliveryTransaction,
        tempWorkbookPath: tempPath,
        workbookPath,
        receiptPath: storage.workbookScope,
        token: prepared.token
      });
      await deliveryMaybeFault('after_workbook_delivery_commit', Object.freeze({
        completion: structuredClone(completion),
        workbookPath
      }));
    }, completion);
    tempPath = null;
    return Object.freeze({
      workbookPath,
      ...completion,
      backupPath
    });
  } finally {
    if (tempPath !== null) await fs.rm(tempPath, { force: true }).catch(() => {});
    await releasePipelineLock(storage.pipelineLock, {
      kind: 'workbook_build', key: 'current-formal', token: lock.token
    });
  }
};
