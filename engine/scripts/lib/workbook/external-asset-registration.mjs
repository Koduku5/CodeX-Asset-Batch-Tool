import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { loadArtifactTool } from '../load_artifact_tool.mjs';
import { extractExplicitIdentityRows } from './explicit-identity-rows.mjs';
import { cleanText, isObject, matchesAssetId } from '../pipeline_runtime.mjs';
import { emptyImportance, IMPORTANCE_HEADERS, IMPORTANCE_LABELS, validateImportance } from '../asset-importance.mjs';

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

export const FINAL_EXTERNAL_ASSET_WORKBOOK_LAYOUT = Object.freeze([
  Object.freeze({
    sheetName: '角色资产',
    targetSheetName: '角色',
    coreHeaders: Object.freeze(['资产ID', '角色主体', '服装类型', '制作说明']),
    assetIdHeader: '资产ID',
    assetNameHeaders: Object.freeze(['角色主体', '服装类型']),
    productionNotesHeader: '制作说明'
  }),
  Object.freeze({
    sheetName: '场景资产',
    targetSheetName: '场景',
    coreHeaders: Object.freeze(['资产ID', '场景名称', '制作说明']),
    assetIdHeader: '资产ID',
    assetNameHeaders: Object.freeze(['场景名称']),
    productionNotesHeader: '制作说明'
  }),
  Object.freeze({
    sheetName: '群演资产',
    targetSheetName: '群演',
    coreHeaders: Object.freeze(['资产ID', '群演名称', '制作说明']),
    assetIdHeader: '资产ID',
    assetNameHeaders: Object.freeze(['群演名称']),
    productionNotesHeader: '制作说明'
  }),
  Object.freeze({
    sheetName: '生物_怪兽',
    targetSheetName: '生物',
    coreHeaders: Object.freeze(['资产ID', '名称', '制作说明']),
    assetIdHeader: '资产ID',
    assetNameHeaders: Object.freeze(['名称']),
    productionNotesHeader: '制作说明'
  }),
  Object.freeze({
    sheetName: '道具资产',
    targetSheetName: '道具',
    coreHeaders: Object.freeze(['资产ID', '道具名称', '视觉描述']),
    assetIdHeader: '资产ID',
    assetNameHeaders: Object.freeze(['道具名称']),
    productionNotesHeader: '视觉描述'
  })
]);

const SHEET_BY_NAME = new Map(EXTERNAL_ASSET_WORKBOOK_LAYOUT.map((sheet) => [sheet.sheetName, sheet]));
const FINAL_SHEET_BY_NAME = new Map(
  FINAL_EXTERNAL_ASSET_WORKBOOK_LAYOUT.map((sheet) => [sheet.sheetName, sheet])
);
const REQUIRED_ASSET_HEADERS = Object.freeze(['资产ID', '资产名称', '制作说明']);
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

const validateLegacySheetHeaders = (sheet, errors) => {
  const headers = Array.isArray(sheet.rows?.[0]) ? sheet.rows[0] : [];
  if (sheet.definition.assetSheet) {
    const requiredHeaders = headers.slice(0, REQUIRED_ASSET_HEADERS.length);
    if (!allHeadersMatch(requiredHeaders, REQUIRED_ASSET_HEADERS)) {
      errors.push(error(
        sheet.name,
        1,
        '表头',
        `前三列必须依次为：${REQUIRED_ASSET_HEADERS.join('、')}；其余列可省略或忽略`
      ));
    }
  } else if (!allHeadersMatch(headers, sheet.definition.headers)) {
    errors.push(error(sheet.name, 1, '表头', `必须严格匹配模板：${sheet.definition.headers.join('、')}`));
  }
};

const sameSequence = (actual, expected) => JSON.stringify(actual) === JSON.stringify(expected);

const locateFinalHeader = (sheet, definition, errors) => {
  const rows = Array.isArray(sheet.rows) ? sheet.rows : [];
  const candidates = [];
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = Array.isArray(rows[rowIndex]) ? rows[rowIndex] : [];
    const normalized = row.map(normalizedText);
    if (definition.coreHeaders.every((header) => normalized.includes(header))) {
      candidates.push({ rowIndex, normalized });
    }
  }
  if (candidates.length !== 1) {
    errors.push(error(
      sheet.name,
      candidates.length ? candidates[0].rowIndex + 1 : 0,
      '表头',
      `必须且只能存在一行同时包含核心表头：${definition.coreHeaders.join('、')}`
    ));
    return null;
  }
  const candidate = candidates[0];
  const duplicateHeaders = definition.coreHeaders.filter(
    (header) => candidate.normalized.filter((value) => value === header).length !== 1
  );
  if (duplicateHeaders.length) {
    errors.push(error(
      sheet.name,
      candidate.rowIndex + 1,
      '表头',
      `核心表头不能缺失或重复：${duplicateHeaders.join('、')}`
    ));
    return null;
  }
  return {
    rowIndex: candidate.rowIndex,
    normalized: candidate.normalized,
    columnByHeader: new Map(definition.coreHeaders.map((header) => [
      header,
      candidate.normalized.indexOf(header)
    ]))
  };
};

const rowHasContent = (row, formulaRow) => row.some(hasCellValue) || formulaRow.some(hasCellValue);

const optionalHeaderColumn = ({ header, headerName, sheetName, errors }) => {
  const indexes = header.normalized.flatMap((value, index) => value === headerName ? [index] : []);
  if (indexes.length > 1) {
    errors.push(error(sheetName, header.rowIndex + 1, '表头', `${headerName}不能重复`));
    return null;
  }
  return indexes[0] ?? null;
};

const importedImportance = ({ columns, row, formulaRow, sheetName, rowNumber, errors }) => {
  const values = columns.map((columnIndex, index) => optionalTextAtColumn({
    columnIndex, headerName: IMPORTANCE_HEADERS[index], row, formulaRow, sheetName, rowNumber, errors
  }));
  if (!values.some(Boolean)) return null;
  const level = Object.entries(IMPORTANCE_LABELS).find(([, label]) => label === values[0])?.[0] ?? null;
  if (values[0] && !level) errors.push(error(sheetName, rowNumber, '剧情重要性', '必须是核心、重要、一般或次要'));
  const status = values[1]?.startsWith('待复核') ? 'needs_review'
    : level ? 'assessed' : values[1]?.startsWith('评估失败') ? 'failed' : 'unassessed';
  const importance = { ...emptyImportance(), source: 'external', level, status,
    reason: values[2] || (level ? '外部表提供的等级，尚未核验本项目原文。' : ''),
    focus: values[3] || '', evidenceLocations: values[4] ? values[4].split(/\r?\n/u) : [] };
  try { validateImportance(importance); } catch (cause) { errors.push(error(sheetName, rowNumber, '剧情重要性', cause.message)); }
  return importance;
};

const optionalTextAtColumn = ({ columnIndex, headerName, row, formulaRow, sheetName, rowNumber, errors }) => {
  if (columnIndex === null) return null;
  const value = cellText({
    value: row[columnIndex],
    formula: formulaRow[columnIndex],
    sheetName,
    rowNumber,
    field: headerName,
    errors
  });
  return value || null;
};

const optionalFinalCount = ({ columnIndex, row, formulaRow, sheetName, rowNumber, errors }) => {
  const headerName = '出场次数';
  if (columnIndex === null) return null;
  const value = row[columnIndex];
  const formula = formulaRow[columnIndex];
  if (formulaLike(formula) || formulaLike(value)) {
    errors.push(error(sheetName, rowNumber, headerName, '不允许使用公式'));
    return null;
  }
  if (!hasCellValue(value)) return null;
  if (!Number.isInteger(value) || value < 0) {
    errors.push(error(sheetName, rowNumber, headerName, '必须为非负整数'));
    return null;
  }
  return value;
};

const validateRecord = ({
  assetId,
  assetName,
  assetNameField,
  productionNotes,
  productionNotesField,
  rowNumber,
  sheetName,
  targetSheetName,
  allIds,
  errors
}) => {
  if (assetId && assetId.length > MAX_ASSET_ID_LENGTH) {
    errors.push(error(sheetName, rowNumber, '资产ID', `不能超过 ${MAX_ASSET_ID_LENGTH} 个字符`));
  }
  if (assetName && assetName.length > MAX_ASSET_NAME_LENGTH) {
    errors.push(error(sheetName, rowNumber, assetNameField, `不能超过 ${MAX_ASSET_NAME_LENGTH} 个字符`));
  }
  if (productionNotes && productionNotes.length > MAX_PRODUCTION_NOTES_LENGTH) {
    errors.push(error(
      sheetName,
      rowNumber,
      productionNotesField,
      `不能超过 ${MAX_PRODUCTION_NOTES_LENGTH} 个字符`
    ));
  }
  if (assetId && !matchesAssetId(targetSheetName, assetId, { externalAssetSource: true })) {
    errors.push(error(sheetName, rowNumber, '资产ID', '格式与当前资产类别不匹配'));
  }
  if (assetId && allIds.has(assetId)) {
    errors.push(error(sheetName, rowNumber, '资产ID', '与其他资产重复'));
  }
  if (assetId) allIds.add(assetId);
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
  const legacyNames = EXTERNAL_ASSET_WORKBOOK_LAYOUT.map((sheet) => sheet.sheetName);
  const assetOnlyNames = [...EXTERNAL_ASSET_SHEET_ORDER];
  const finalNames = FINAL_EXTERNAL_ASSET_WORKBOOK_LAYOUT.map((sheet) => sheet.sheetName);
  const profile = sameSequence(names, legacyNames) || sameSequence(names, assetOnlyNames)
    ? 'legacy'
    : sameSequence(names, finalNames) ? 'final' : null;
  if (!profile) {
    throw new ExternalAssetWorkbookValidationError([error(
      '工作簿',
      0,
      'Sheet',
      `必须且只能按顺序包含旧格式：${legacyNames.join('、')}；或：${assetOnlyNames.join('、')}；或最终格式：${finalNames.join('、')}`
    )]);
  }

  const assets = Object.fromEntries(EXTERNAL_ASSET_SHEET_ORDER.map((sheetName) => [sheetName, []]));
  const allIds = new Set();
  let assetCount = 0;

  if (profile === 'final') {
    for (const rawSheet of sheets) {
      const definition = FINAL_SHEET_BY_NAME.get(rawSheet.name);
      const header = locateFinalHeader(rawSheet, definition, errors);
      if (!header) continue;
      const scriptSettingColumn = optionalHeaderColumn({
        header,
        headerName: '剧本设定',
        sheetName: rawSheet.name,
        errors
      });
      const appearanceCountColumn = optionalHeaderColumn({
        header,
        headerName: '出场次数',
        sheetName: rawSheet.name,
        errors
      });
      const importanceColumns = IMPORTANCE_HEADERS.map((headerName) => optionalHeaderColumn({ header, headerName, sheetName: rawSheet.name, errors }));
      const rows = Array.isArray(rawSheet.rows) ? rawSheet.rows : [];
      const formulas = Array.isArray(rawSheet.formulas) ? rawSheet.formulas : [];
      for (let rowIndex = header.rowIndex + 1; rowIndex < rows.length; rowIndex += 1) {
        const row = Array.isArray(rows[rowIndex]) ? rows[rowIndex] : [];
        const formulaRow = Array.isArray(formulas[rowIndex]) ? formulas[rowIndex] : [];
        if (!rowHasContent(row, formulaRow)) continue;
        const rowNumber = rowIndex + 1;
        const readCore = (headerName) => {
          const columnIndex = header.columnByHeader.get(headerName);
          return cellText({
            value: row[columnIndex],
            formula: formulaRow[columnIndex],
            sheetName: rawSheet.name,
            rowNumber,
            field: headerName,
            errors
          });
        };
        const assetId = readCore(definition.assetIdHeader);
        const assetNameParts = definition.assetNameHeaders.map(readCore);
        const productionNotes = readCore(definition.productionNotesHeader);
        const scriptSetting = optionalTextAtColumn({
          columnIndex: scriptSettingColumn,
          headerName: '剧本设定',
          row,
          formulaRow,
          sheetName: rawSheet.name,
          rowNumber,
          errors
        });
        const appearanceCount = optionalFinalCount({
          columnIndex: appearanceCountColumn,
          row,
          formulaRow,
          sheetName: rawSheet.name,
          rowNumber,
          errors
        });
        const importance = importedImportance({ columns: importanceColumns, row, formulaRow, sheetName: rawSheet.name, rowNumber, errors });
        if (!assetId) errors.push(error(rawSheet.name, rowNumber, definition.assetIdHeader, '不能为空'));
        definition.assetNameHeaders.forEach((headerName, index) => {
          if (!assetNameParts[index]) errors.push(error(rawSheet.name, rowNumber, headerName, '不能为空'));
        });
        if (!productionNotes) {
          errors.push(error(rawSheet.name, rowNumber, definition.productionNotesHeader, '不能为空'));
        }
        const assetName = assetNameParts.length === 2 && assetNameParts.every(Boolean)
          ? `${assetNameParts[0]}（${assetNameParts[1]}）`
          : assetNameParts.length === 1 ? assetNameParts[0] : '';
        validateRecord({
          assetId,
          assetName,
          assetNameField: definition.assetNameHeaders.length === 2
            ? '资产名称'
            : definition.assetNameHeaders[0],
          productionNotes,
          productionNotesField: definition.productionNotesHeader,
          rowNumber,
          sheetName: rawSheet.name,
          targetSheetName: definition.targetSheetName,
          allIds,
          errors
        });
        if (assetId && assetName && productionNotes) {
          assets[definition.targetSheetName].push(Object.freeze({
            assetId,
            assetName,
            productionNotes,
            ...(scriptSetting === null ? {} : { scriptSetting }),
            ...(appearanceCount === null ? {} : { appearanceCount }),
            ...(importance ? { importance } : {}),
            rowNumber
          }));
          assetCount += 1;
        }
      }
    }
  } else {
    for (const rawSheet of sheets) {
      const definition = SHEET_BY_NAME.get(rawSheet?.name);
      if (!definition) continue;
      const sheet = { ...rawSheet, definition };
      validateLegacySheetHeaders(sheet, errors);
      if (!definition.assetSheet) continue;

      const rows = Array.isArray(rawSheet.rows) ? rawSheet.rows : [];
      const formulas = Array.isArray(rawSheet.formulas) ? rawSheet.formulas : [];
      const headers = Array.isArray(rows[0]) ? rows[0] : [];
      const importanceColumns = IMPORTANCE_HEADERS.map((headerName) => optionalHeaderColumn({
        header: { normalized: headers.map(normalizedText), rowIndex: 0 }, headerName, sheetName: rawSheet.name, errors
      }));
      const scriptSettingColumn = optionalHeaderColumn({
        header: { normalized: headers.map(normalizedText), rowIndex: 0 },
        headerName: '剧本设定',
        sheetName: rawSheet.name,
        errors
      });
      for (let rowIndex = 1; rowIndex < rows.length; rowIndex += 1) {
        const row = Array.isArray(rows[rowIndex]) ? rows[rowIndex] : [];
        const formulaRow = Array.isArray(formulas[rowIndex]) ? formulas[rowIndex] : [];
        const rowNumber = rowIndex + 1;
        if (!rowHasContent(row, formulaRow)) continue;

        const assetId = cellText({ value: row[0], formula: formulaRow[0], sheetName: rawSheet.name, rowNumber, field: '资产ID', errors });
        const assetName = cellText({ value: row[1], formula: formulaRow[1], sheetName: rawSheet.name, rowNumber, field: '资产名称', errors });
        const productionNotes = cellText({ value: row[2], formula: formulaRow[2], sheetName: rawSheet.name, rowNumber, field: '制作说明', errors });
        const importance = importedImportance({ columns: importanceColumns, row, formulaRow, sheetName: rawSheet.name, rowNumber, errors });
        const scriptSetting = optionalTextAtColumn({
          columnIndex: scriptSettingColumn,
          row,
          formulaRow,
          headerName: '剧本设定',
          sheetName: rawSheet.name,
          rowNumber,
          errors
        });
        if (!assetId) errors.push(error(rawSheet.name, rowNumber, '资产ID', '不能为空'));
        if (!assetName) errors.push(error(rawSheet.name, rowNumber, '资产名称', '不能为空'));
        if (!productionNotes) errors.push(error(rawSheet.name, rowNumber, '制作说明', '不能为空'));
        validateRecord({
          assetId,
          assetName,
          assetNameField: '资产名称',
          productionNotes,
          productionNotesField: '制作说明',
          rowNumber,
          sheetName: rawSheet.name,
          targetSheetName: rawSheet.name,
          allIds,
          errors
        });
        if (assetId && assetName && productionNotes) {
          assets[rawSheet.name].push(Object.freeze({
            assetId,
            assetName,
            productionNotes,
            ...(scriptSetting === null ? {} : { scriptSetting }),
            ...(importance ? { importance } : {}),
            rowNumber
          }));
          assetCount += 1;
        }
      }
    }
  }
  if (assetCount === 0) errors.push(error('工作簿', 0, '资产数据', '至少需要填写一条资产记录'));
  if (assetCount > MAX_ASSETS) errors.push(error('工作簿', 0, '资产数据', `资产总数不能超过 ${MAX_ASSETS}`));
  if (errors.length) throw new ExternalAssetWorkbookValidationError(errors);
  const identityRows = extractExplicitIdentityRows(sheets, assets, FINAL_EXTERNAL_ASSET_WORKBOOK_LAYOUT);
  const assetNames = new Set();
  const forms = new Set();
  const recordsById = new Map(Object.values(assets).flat().map((asset) => [asset.assetId, asset]));
  for (const row of identityRows) {
    const record = recordsById.get(row.assetId);
    const nameKey = JSON.stringify([row.category, record.assetName]);
    const formKey = row.subjectName && row.formName ? JSON.stringify([row.category, row.subjectName, row.formName]) : null;
    if (assetNames.has(nameKey) || formKey && forms.has(formKey)) {
      errors.push(error(row.sheetName, row.rowNumber, '资产名称', '同一主体存在重复造型，请合并重复行后重新导入'));
    }
    assetNames.add(nameKey);
    if (formKey) forms.add(formKey);
  }
  if (errors.length) throw new ExternalAssetWorkbookValidationError(errors);
  return Object.freeze({
    assetCount,
    identityRows,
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
    identityRows: parsed.identityRows,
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
      const requiredKeys = ['assetId', 'assetName', 'productionNotes', 'rowNumber'];
      const allowedKeys = new Set([...requiredKeys, 'appearanceCount', 'scriptSetting', 'importance']);
      const keys = isObject(record) ? Object.keys(record) : [];
      if (!isObject(record)
        || requiredKeys.some((key) => !Object.hasOwn(record, key))
        || keys.some((key) => !allowedKeys.has(key))
        || !matchesAssetId(sheetName, cleanText(record.assetId), { externalAssetSource: true })
        || !cleanText(record.assetName) || cleanText(record.assetName).length > MAX_ASSET_NAME_LENGTH
        || !cleanText(record.productionNotes) || cleanText(record.productionNotes).length > MAX_PRODUCTION_NOTES_LENGTH
        || (Object.hasOwn(record, 'scriptSetting')
          && (!cleanText(record.scriptSetting)
            || cleanText(record.scriptSetting).length > MAX_PRODUCTION_NOTES_LENGTH))
        || (Object.hasOwn(record, 'appearanceCount')
          && (!Number.isInteger(record.appearanceCount) || record.appearanceCount < 0))
        || !Number.isInteger(record.rowNumber) || record.rowNumber < 2
        || ids.has(record.assetId) || names.has(cleanText(record.assetName))
      ) return false;
      if (Object.hasOwn(record, 'importance')) {
        try { validateImportance(record.importance); } catch { return false; }
        if (record.importance.source !== 'external' || record.importance.assessmentId !== null) return false;
      }
      ids.add(record.assetId);
      names.add(cleanText(record.assetName));
      count += 1;
    }
  }
  return count === value.assetCount;
};
