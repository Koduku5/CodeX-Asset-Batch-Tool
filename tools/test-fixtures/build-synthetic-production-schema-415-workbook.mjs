#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

import { loadArtifactTool } from '../../engine/scripts/lib/load_artifact_tool.mjs';

const FIXED_BUILD_TIME = Date.parse('2026-08-27T00:00:00.000Z');
const NativeDate = Date;
let pseudoRandomState = 0x1300415;
let deterministicByteCounter = 0;

// artifact-tool intentionally creates fresh workbook identities and ZIP timestamps.
// Pin the isolated builder process so rebuilding this regression fixture is byte-for-byte stable.
globalThis.Date = class FixedFixtureDate extends NativeDate {
  constructor(...arguments_) {
    super(...(arguments_.length ? arguments_ : [FIXED_BUILD_TIME]));
  }

  static now() {
    return FIXED_BUILD_TIME;
  }
};
Math.random = () => {
  pseudoRandomState = (pseudoRandomState + 0x6D2B79F5) >>> 0;
  let value = pseudoRandomState;
  value = Math.imul(value ^ (value >>> 15), value | 1);
  value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
  return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
};

const deterministicBytes = (length) => {
  const output = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const block = createHash('sha256')
      .update(`ka-synthetic-production-schema-415:${deterministicByteCounter}`)
      .digest();
    deterministicByteCounter += 1;
    block.copy(output, offset, 0, Math.min(block.length, length - offset));
    offset += Math.min(block.length, length - offset);
  }
  return output;
};

if (globalThis.crypto) {
  Object.defineProperty(globalThis.crypto, 'getRandomValues', {
    configurable: true,
    value: (array) => {
      const bytes = deterministicBytes(array.byteLength);
      new Uint8Array(array.buffer, array.byteOffset, array.byteLength).set(bytes);
      return array;
    }
  });
  Object.defineProperty(globalThis.crypto, 'randomUUID', {
    configurable: true,
    value: () => {
      const bytes = deterministicBytes(16);
      bytes[6] = (bytes[6] & 0x0F) | 0x40;
      bytes[8] = (bytes[8] & 0x3F) | 0x80;
      const hex = bytes.toString('hex');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
  });
}

const { SpreadsheetFile, Workbook } = await loadArtifactTool();

const outputPath = path.resolve(
  process.argv[2] ?? 'tests/fixtures/external-assets/synthetic-production-schema-415.xlsx'
);
const previewDirectory = path.resolve(process.argv[3] ?? path.join(path.dirname(outputPath), 'previews'));

const pad = (value) => String(value).padStart(3, '0');

const sheetDefinitions = Object.freeze([
  Object.freeze({
    name: '角色资产',
    tableName: 'SyntheticRoles415',
    headers: Object.freeze(['序号', '角色主体', '服装类型', '资产ID', '制作说明', '身份标签', '辅助校验']),
    widths: Object.freeze([9, 18, 22, 18, 48, 16, 22]),
    rows: Array.from({ length: 107 }, (_, index) => {
      const number = index + 1;
      const subject = number <= 2 ? '袁基' : `角色主体${pad(number)}`;
      const costume = number === 1
        ? '太仆朝会礼服'
        : number === 2 ? '雨夜便服' : `第${pad(number)}套服装`;
      const notes = number === 1
        ? '四十岁，沉稳克制，深色朝服配玉带，保持全身比例与服饰层次清晰。'
        : `角色${pad(number)}的确定性制作说明：正面全身，轮廓清楚，材质与服装细节可辨。`;
      return [
        number,
        subject,
        costume,
        `CHR-${pad(number)}-S07`,
        notes,
        number <= 8 ? '核心角色' : '一般角色',
        `AUX-ROLE-${pad(number)}`
      ];
    })
  }),
  Object.freeze({
    name: '场景资产',
    tableName: 'SyntheticScenes415',
    headers: Object.freeze(['资产重要性', '资产ID', '场景名称', '制作说明', '出场集数', '辅助校验']),
    widths: Object.freeze([14, 18, 24, 52, 16, 22]),
    rows: Array.from({ length: 144 }, (_, index) => {
      const number = index + 1;
      return [
        number <= 12 ? 'A' : 'B',
        `ENV-${pad(number)}-S07`,
        number === 1 ? '洛阳宫城' : `场景${pad(number)}`,
        number === 1
          ? '汉末宫城全景，晨雾中的朱墙与层叠宫阙，空间纵深明确。'
          : `场景${pad(number)}的确定性制作说明：建立镜头、空间层次清楚、光线方向统一。`,
        `EP-${((number - 1) % 24) + 1}`,
        `AUX-SCENE-${pad(number)}`
      ];
    })
  }),
  Object.freeze({
    name: '群演资产',
    tableName: 'SyntheticExtras415',
    headers: Object.freeze(['群演名称', '阵营', '制作说明', '资产ID', '辅助校验']),
    widths: Object.freeze([24, 16, 52, 18, 22]),
    rows: Array.from({ length: 101 }, (_, index) => {
      const number = index + 1;
      return [
        number === 1 ? '朝会百官' : `群演组合${pad(number)}`,
        number % 2 === 0 ? '地方阵营' : '朝廷阵营',
        number === 1
          ? '着礼服列班，队列疏密有序，人物轮廓存在轻微差异。'
          : `群演${pad(number)}的确定性制作说明：多人组合，服装统一且个体轮廓有差异。`,
        `EXT-${pad(number)}-S07`,
        `AUX-EXTRA-${pad(number)}`
      ];
    })
  }),
  Object.freeze({
    name: '生物_怪兽',
    tableName: 'SyntheticCreatures415',
    headers: Object.freeze(['名称', '资产ID', '危险等级', '制作说明', '辅助校验']),
    widths: Object.freeze([24, 18, 14, 52, 22]),
    rows: Array.from({ length: 7 }, (_, index) => {
      const number = index + 1;
      return [
        number === 1 ? '赤兔马' : `生物${pad(number)}`,
        `CRE-${pad(number)}-S07`,
        number <= 2 ? '高' : '中',
        number === 1
          ? '高大神骏，赤红毛色，肌肉结构与鬃毛走向清晰。'
          : `生物${pad(number)}的确定性制作说明：完整体态、关键器官与表面材质清晰。`,
        `AUX-CREATURE-${pad(number)}`
      ];
    })
  }),
  Object.freeze({
    name: '道具资产',
    tableName: 'SyntheticProps415',
    headers: Object.freeze(['资产重要性', '视觉描述', '道具名称', '资产ID', '关联角色', '辅助校验']),
    widths: Object.freeze([14, 52, 24, 18, 18, 22]),
    rows: Array.from({ length: 56 }, (_, index) => {
      const number = index + 1;
      return [
        number <= 10 ? 'A' : 'B',
        number === 1
          ? '玄铁长枪，枪缨暗红，金属磨损与锻造纹理可见。'
          : `道具${pad(number)}的确定性视觉描述：材质、结构、磨损和尺寸比例均可辨。`,
        number === 1 ? '丈八蛇矛' : `道具${pad(number)}`,
        `PRP-${pad(number)}-S07`,
        number % 3 === 0 ? '袁基' : '',
        `AUX-PROP-${pad(number)}`
      ];
    })
  })
]);

const columnName = (oneBasedIndex) => {
  let remaining = oneBasedIndex;
  let result = '';
  while (remaining > 0) {
    remaining -= 1;
    result = String.fromCharCode(65 + (remaining % 26)) + result;
    remaining = Math.floor(remaining / 26);
  }
  return result;
};

const workbook = Workbook.create();

for (const definition of sheetDefinitions) {
  const sheet = workbook.worksheets.add(definition.name);
  const lastColumn = columnName(definition.headers.length);
  const lastRow = definition.rows.length + 5;
  const title = sheet.getRange(`A1:${lastColumn}1`);
  const subtitle = sheet.getRange(`A2:${lastColumn}2`);
  const provenance = sheet.getRange(`A4:${lastColumn}4`);

  title.merge();
  title.values = [[`${definition.name}｜1.3.0 合成生产结构压力夹具`]];
  subtitle.merge();
  subtitle.values = [['核心字段按表头名称定位；带 AUX 前缀的辅助字段必须被登记解析器忽略。']];
  provenance.merge();
  provenance.values = [['合成固定数据集：S07，共 415 条；只验证结构与规模，不代表真实制作样本。']];

  const headerRange = sheet.getRangeByIndexes(4, 0, 1, definition.headers.length);
  headerRange.values = [[...definition.headers]];
  const dataRange = sheet.getRangeByIndexes(5, 0, definition.rows.length, definition.headers.length);
  dataRange.values = definition.rows;

  title.format = {
    fill: '#172554',
    font: { bold: true, color: '#FFFFFF', size: 16 },
    verticalAlignment: 'center'
  };
  title.format.rowHeight = 30;
  subtitle.format = {
    fill: '#DBEAFE',
    font: { color: '#1E3A8A', size: 10 },
    verticalAlignment: 'center',
    wrapText: true
  };
  subtitle.format.rowHeight = 28;
  provenance.format = {
    fill: '#EFF6FF',
    font: { color: '#475569', italic: true, size: 9 },
    verticalAlignment: 'center'
  };
  provenance.format.rowHeight = 22;
  headerRange.format = {
    fill: '#0F766E',
    font: { bold: true, color: '#FFFFFF' },
    horizontalAlignment: 'center',
    verticalAlignment: 'center',
    wrapText: true,
    borders: { preset: 'outside', style: 'medium', color: '#115E59' }
  };
  headerRange.format.rowHeight = 26;
  dataRange.format = {
    font: { color: '#0F172A', size: 10 },
    verticalAlignment: 'top',
    wrapText: true,
    borders: {
      insideHorizontal: { style: 'thin', color: '#CBD5E1' },
      bottom: { style: 'thin', color: '#94A3B8' }
    }
  };
  dataRange.format.rowHeight = 32;
  sheet.getRangeByIndexes(5, 0, definition.rows.length, 1).format.numberFormat = '0';
  definition.widths.forEach((width, columnIndex) => {
    sheet.getRangeByIndexes(0, columnIndex, lastRow, 1).format.columnWidth = width;
  });
  sheet.freezePanes.freezeRows(5);
  sheet.showGridLines = false;
  const table = sheet.tables.add(`A5:${lastColumn}${lastRow}`, true, definition.tableName);
  table.style = 'TableStyleMedium2';
  table.showBandedRows = true;
  table.showFilterButton = true;
}

await mkdir(previewDirectory, { recursive: true });

const inspections = [];
for (const definition of sheetDefinitions) {
  const lastColumn = columnName(definition.headers.length);
  const inspection = await workbook.inspect({
    kind: 'table',
    range: `${definition.name}!A1:${lastColumn}${Math.min(10, definition.rows.length + 5)}`,
    include: 'values,formulas',
    tableMaxRows: 10,
    tableMaxCols: definition.headers.length,
    maxChars: 5_000
  });
  inspections.push({ sheet: definition.name, ndjson: inspection.ndjson });

  const preview = await workbook.render({
    sheetName: definition.name,
    range: `A1:${lastColumn}${Math.min(18, definition.rows.length + 5)}`,
    scale: 1.2,
    format: 'png'
  });
  await writeFile(
    path.join(previewDirectory, `${definition.name}.png`),
    new Uint8Array(await preview.arrayBuffer())
  );
}

const formulaErrors = await workbook.inspect({
  kind: 'match',
  searchTerm: '#REF!|#DIV/0!|#VALUE!|#NAME\\?|#N/A',
  options: { useRegex: true, maxResults: 300 },
  summary: 'synthetic production-schema 415 final formula error scan',
  maxChars: 5_000
});

await mkdir(path.dirname(outputPath), { recursive: true });
const exported = await SpreadsheetFile.exportXlsx(workbook);
await exported.save(outputPath);

const sha256 = createHash('sha256').update(await readFile(outputPath)).digest('hex');
console.log(JSON.stringify({
  outputPath,
  sha256,
  assetCount: sheetDefinitions.reduce((sum, definition) => sum + definition.rows.length, 0),
  sheetCounts: Object.fromEntries(sheetDefinitions.map((definition) => [definition.name, definition.rows.length])),
  inspections,
  formulaErrors: formulaErrors.ndjson,
  previewDirectory
}, null, 2));
