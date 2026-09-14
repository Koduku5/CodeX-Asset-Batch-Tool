import { readDefaultFormEvidence } from './default-form-evidence.mjs';

const normalize = (value) => typeof value === 'string' ? value.normalize('NFC').trim() : '';
const subjects = ['角色主体', '主体', '场景名称', '群演名称', '名称', '道具名称'];
const forms = ['服装类型', '造型', '形态'];
const identityFromName = (name) => {
  const match = normalize(name).match(/^([^【】（）()]+)(?:【([^【】]+)】|（([^（）]+)）|\(([^()]+)\))$/u);
  if (!match) return null;
  const subjectName = normalize(match[1]);
  const formName = normalize(match[2] ?? match[3] ?? match[4]);
  return subjectName && formName ? { subjectName, formName } : null;
};

// Retain evidence separately: none of these fields extends the formal record.
// A three-column asset name such as 小明（校服） already carries both identities.
// Optional explicit columns take precedence; production text stays unchanged.
export const extractExplicitIdentityRows = (sheets, assets, definitions) => Object.entries(assets).flatMap(([category, records]) => {
  const definition = definitions.find((item) => item.targetSheetName === category);
  const sheet = sheets.find((item) => item.name === category)
    ?? sheets.find((item) => item.name === definition?.sheetName);
  const header = sheet.name === category ? sheet.rows[0] : sheet.rows.find((row) =>
    definition.coreHeaders.every((label) => row.some((value) => normalize(value) === label)));
  return records.map((record) => {
    const originalRow = sheet.rows[record.rowNumber - 1] ?? [];
    const originalFormulas = sheet.formulas?.[record.rowNumber - 1] ?? [];
    const reasons = [];
    const named = identityFromName(record.assetName);
    const field = (labels, label, nameField) => {
      const indexes = header.flatMap((value, index) => labels.includes(normalize(value)) ? [index] : []);
      if (!indexes.length && named) return named[nameField];
      if (indexes.length !== 1) { reasons.push(`缺少或重复的${label}列`); return null; }
      const index = indexes[0];
      const value = normalize(originalRow[index]);
      if (!value || /^[=+@]/u.test(value) || /^[=+@]/u.test(normalize(originalFormulas[index]))) {
        reasons.push(`${label}必须是明确文本`); return null;
      }
      return value;
    };
    const subjectName = field(subjects, '主体', 'subjectName');
    const formName = field(forms, '造型', 'formName');
    const sourceColumns = header.flatMap((label, index) => normalize(label) === '主体标识' ? [index] : []);
    const subjectSourceId = sourceColumns.length === 1 ? normalize(originalRow[sourceColumns[0]]) || null : null;
    if (sourceColumns.length > 1) reasons.push('主体标识列重复');
    return { category, assetId: record.assetId, sheetName: sheet.name, rowNumber: record.rowNumber,
      subjectName, formName, subjectSourceId, defaultEvidence: readDefaultFormEvidence({ headers: header, row: originalRow, formulas: originalFormulas }),
      originalHeaders: [...header], originalRow: [...originalRow], originalFormulas: [...originalFormulas], reasons };
  });
});

export const findDuplicateIdentityRows = (identityRows, assets) => {
  const assetNames = new Set();
  const formNames = new Set();
  const recordsById = new Map(Object.values(assets).flat().map((asset) => [asset.assetId, asset]));
  return identityRows.filter((row) => {
    const record = recordsById.get(row.assetId);
    const nameKey = JSON.stringify([row.category, record.assetName]);
    const formKey = row.subjectName && row.formName
      ? JSON.stringify([row.category, row.subjectName, row.formName]) : null;
    const duplicate = assetNames.has(nameKey) || Boolean(formKey && formNames.has(formKey));
    assetNames.add(nameKey);
    if (formKey) formNames.add(formKey);
    return duplicate;
  });
};
