import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { loadArtifactTool } from '../load_artifact_tool.mjs';
import { ASSET_ID_PATTERNS, cleanText, isObject } from '../pipeline_runtime.mjs';

export const EXTERNAL_ASSET_SHEET_ORDER = Object.freeze([
  '角色', '生物', '群演', '场景', '道具'
]);

export const EXTERNAL_ASSET_WORKBOOK_LAYOUT = Object.freeze([
  Object.freeze({ sheetName: '剧本解析', headers: Object.freeze(['解析项', '内容']), assetSheet: false }),
  Object.freeze({ sheetName: '角色', headers: Object.freeze(['资产ID', '资产名称', '制作说明', '阵营', '剧本设定', '推演依据', '自动化', '负责人', '精修', '状态', '最终确认', '返修意见']), assetSheet: true }),
  Object.freeze({ sheetName: '生物', headers: Object.freeze(['资产ID', '资产名称', '制作说明', '阵营', '剧本设定', '推演依据', '自动化', '负责人', '精修', '状态', '最终确认', '返修意见']), assetSheet: true }),
  Object.freeze({ sheetName: '群演', headers: Object.freeze(['资产ID', '资产名称', '制作说明', '阵营', '剧本设定', '推演依据', '自动化', '负责人', '精修', '审核', '返修建议']), assetSheet: true }),
  Object.freeze({ sheetName: '场景', headers: Object.freeze(['资产ID', '资产名称', '制作说明', '剧本设定', '推演依据', '自动化', '负责人', '精修', '审核', '最终确认', '返修建议']), assetSheet: true }),
  Object.freeze({ sheetName: '道具', headers: Object.freeze(['资产ID', '资产名称', '制作说明', '剧本设定', '推演依据', '自动化', '负责人', '精修', '状态', '最终确认', '返修建议']), assetSheet: true })
]);

const SHEET_BY_NAME = new Map(EXTERNAL_ASSET_WORKBOOK_LAYOUT.map((sheet) => [sheet.sheetName, sheet]));
const MAX_ASSETS = 50_000;
const MAX_ASSET_NAME_LENGTH = 160;
const MAX_PRODUCTION_NOTES_LENGTH = 12_000;
const MAX_ASSET_ID_LENGTH = 64;

export class ExternalAssetWorkbookValidationError extends Error {
  constructor(errors) {
    super('资产表校验失败，请修正后重新注册');
    this.name = 'ExternalAssetWorkbookValidationError';
    this.code = 'EXTERNAL_ASSET_WORKBOOK_INVALID';
    this.status = 422;
    this.errors = Object.freeze(errors.map((error) => Object.freeze({ ...error })));
  }
}

const error = (sheetName, rowNumber, field, reason) => ({ sheetName, rowNumber, field, reason });
const normalizedText = (value) => typeof value === 'string' ? value.normalize('NFC').trim() : '';
const hasCellValue = (value) => value !== null && value !== undefined && String(value).trim() !== '';
const formulaLike = (value) => typeof value === 'string' && /^[=+@]/u.test(value.trim());
const allHeadersMatch = (actual, expected) => actual.length === expected.length
  && actual.every((value, index) => normalizedText(value) === expected[index]);

const cellText = ({ value, formula, sheetName, rowNumber, field, errors }) => {
  if (formulaLike(formula) || formulaLike(value)) {
    errors.push(error(sheetName, rowNumber, field, '不允许使用公式'));
    return '';
  }
  if (!hasCellValue(value)) return '';
  if (typeof value !== 'string') {
    errors.push(error(sheetName, rowNumber, field, '必须为文本'));
    return '';
  }
  return normalizedText(value);
};

const validateSheetHeaders = (sheet, errors) => {
  const headers = Array.isArray(sheet.rows?.[0]) ? sheet.rows[0] : [];
  if (!allHeadersMatch(headers, sheet.definition.headers)) {
    errors.push(error(sheet.name, 1, '表头', `必须严格匹配模板：${sheet.definition.headers.join('、')}`));
  }
};

/**
 * Validates extracted workbook matrices. Kept independent from artifact-tool so
 * API, CLI, and unit tests share exactly the same all-or-nothing rules.
 */
export const validateExternalAssetWorkbookMatrices = ({ sheets }) => {
  const errors = [];
  if (!Array.isArray(sheets)) {
    throw new TypeError('sheets must be an array');
  }
  const names = sheets.map((sheet) => sheet?.name);
  const expectedNames = EXTERNAL_ASSET_WORKBOOK_LAYOUT.map((sheet) => sheet.sheetName);
  if (JSON.stringify(names) !== JSON.stringify(expectedNames)) {
    errors.push(error('工作簿', 0, 'Sheet', `必须且只能按顺序包含：${expectedNames.join('、')}`));
  }

  const assets = Object.fromEntries(EXTERNAL_ASSET_SHEET_ORDER.map((sheetName) => [sheetName, []]));
  const allIds = new Set();
  let assetCount = 0;
  for (const rawSheet of sheets) {
    const definition = SHEET_BY_NAME.get(rawSheet?.name);
    if (!definition) continue;
    const sheet = { ...rawSheet, definition };
    validateSheetHeaders(sheet, errors);
    if (!definition.assetSheet) continue;

    const namesInSheet = new Set();
    const rows = Array.isArray(rawSheet.rows) ? rawSheet.rows : [];
    const formulas = Array.isArray(rawSheet.formulas) ? rawSheet.formulas : [];
    for (let rowIndex = 1; rowIndex < rows.length; rowIndex += 1) {
      const row = Array.isArray(rows[rowIndex]) ? rows[rowIndex] : [];
      const formulaRow = Array.isArray(formulas[rowIndex]) ? formulas[rowIndex] : [];
      const rowNumber = rowIndex + 1;
      if (!row.some(hasCellValue)) continue;

      const assetId = cellText({ value: row[0], formula: formulaRow[0], sheetName: rawSheet.name, rowNumber, field: '资产ID', errors });
      const assetName = cellText({ value: row[1], formula: formulaRow[1], sheetName: rawSheet.name, rowNumber, field: '资产名称', errors });
      const productionNotes = cellText({ value: row[2], formula: formulaRow[2], sheetName: rawSheet.name, rowNumber, field: '制作说明', errors });
      if (!assetId) errors.push(error(rawSheet.name, rowNumber, '资产ID', '不能为空'));
      if (!assetName) errors.push(error(rawSheet.name, rowNumber, '资产名称', '不能为空'));
      if (!productionNotes) errors.push(error(rawSheet.name, rowNumber, '制作说明', '不能为空'));
      if (assetId && assetId.length > MAX_ASSET_ID_LENGTH) errors.push(error(rawSheet.name, rowNumber, '资产ID', `不能超过 ${MAX_ASSET_ID_LENGTH} 个字符`));
      if (assetName && assetName.length > MAX_ASSET_NAME_LENGTH) errors.push(error(rawSheet.name, rowNumber, '资产名称', `不能超过 ${MAX_ASSET_NAME_LENGTH} 个字符`));
      if (productionNotes && productionNotes.length > MAX_PRODUCTION_NOTES_LENGTH) errors.push(error(rawSheet.name, rowNumber, '制作说明', `不能超过 ${MAX_PRODUCTION_NOTES_LENGTH} 个字符`));
      if (assetId && !ASSET_ID_PATTERNS[rawSheet.name]?.test(assetId)) {
        errors.push(error(rawSheet.name, rowNumber, '资产ID', '格式与当前资产类别不匹配'));
      }
      if (assetId && allIds.has(assetId)) errors.push(error(rawSheet.name, rowNumber, '资产ID', '与其他资产重复'));
      if (assetName && namesInSheet.has(assetName)) errors.push(error(rawSheet.name, rowNumber, '资产名称', '同类别内不能重复'));
      if (assetId) allIds.add(assetId);
      if (assetName) namesInSheet.add(assetName);
      if (assetId && assetName && productionNotes) {
        assets[rawSheet.name].push(Object.freeze({ assetId, assetName, productionNotes, rowNumber }));
        assetCount += 1;
      }
    }
  }
  if (assetCount === 0) errors.push(error('工作簿', 0, '资产数据', '至少需要填写一条资产记录'));
  if (assetCount > MAX_ASSETS) errors.push(error('工作簿', 0, '资产数据', `资产总数不能超过 ${MAX_ASSETS}`));
  if (errors.length) throw new ExternalAssetWorkbookValidationError(errors);
  return Object.freeze({
    assetCount,
    assets: Object.freeze(Object.fromEntries(EXTERNAL_ASSET_SHEET_ORDER.map((name) => [name, Object.freeze([...assets[name]])])))
  });
};

const sheetMatricesFromWorkbook = (workbook) => workbook.worksheets.items.map((worksheet) => {
  const range = worksheet.getUsedRange(true);
  let formulas = [];
  try {
    formulas = range?.formulas ?? [];
  } catch {
    formulas = [];
  }
  return {
    name: worksheet.name,
    rows: range?.values ?? [],
    formulas
  };
});

export const parseExternalAssetWorkbook = async ({ filePath, filename, registeredAt = new Date().toISOString() }) => {
  const { FileBlob, SpreadsheetFile } = await loadArtifactTool();
  let workbook;
  try {
    workbook = await SpreadsheetFile.importXlsx(await FileBlob.load(filePath));
  } catch (cause) {
    const failure = new ExternalAssetWorkbookValidationError([
      error('工作簿', 0, '文件', '无法读取为有效的 XLSX 资产表')
    ]);
    failure.cause = cause;
    throw failure;
  }
  const parsed = validateExternalAssetWorkbookMatrices({ sheets: sheetMatricesFromWorkbook(workbook) });
  const sha256 = createHash('sha256').update(await readFile(filePath)).digest('hex');
  return Object.freeze({
    version: 1,
    source: 'external-workbook',
    filename,
    sha256,
    registeredAt,
    assets: parsed.assets,
    assetCount: parsed.assetCount
  });
};

export const validateExternalAssetRegistration = (value, { sheetOrder = EXTERNAL_ASSET_SHEET_ORDER } = {}) => {
  if (!isObject(value)
    || value.version !== 1
    || value.source !== 'external-workbook'
    || typeof value.filename !== 'string' || !value.filename.trim()
    || !/^[a-f0-9]{64}$/u.test(value.sha256 ?? '')
    || !Number.isFinite(Date.parse(value.registeredAt ?? ''))
    || !isObject(value.assets)
    || !Number.isInteger(value.assetCount) || value.assetCount < 1 || value.assetCount > MAX_ASSETS
  ) return false;
  if (JSON.stringify(Object.keys(value.assets)) !== JSON.stringify(sheetOrder)) return false;
  let count = 0;
  const ids = new Set();
  for (const sheetName of sheetOrder) {
    const records = value.assets[sheetName];
    if (!Array.isArray(records)) return false;
    const names = new Set();
    for (const record of records) {
      if (!isObject(record)
        || Object.keys(record).sort().join('|') !== 'assetId|assetName|productionNotes|rowNumber'
        || !ASSET_ID_PATTERNS[sheetName]?.test(cleanText(record.assetId))
        || !cleanText(record.assetName) || cleanText(record.assetName).length > MAX_ASSET_NAME_LENGTH
        || !cleanText(record.productionNotes) || cleanText(record.productionNotes).length > MAX_PRODUCTION_NOTES_LENGTH
        || !Number.isInteger(record.rowNumber) || record.rowNumber < 2
        || ids.has(record.assetId) || names.has(record.assetName)
      ) return false;
      ids.add(record.assetId);
      names.add(record.assetName);
      count += 1;
    }
  }
  return count === value.assetCount;
};
