import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { IMPORTANCE_HEADERS } from '../engine/scripts/lib/asset-importance.mjs';

import { buildImageQueueItems } from '../engine/scripts/lib/image_queue_item_builder.mjs';
import {
  EXTERNAL_ASSET_SHEET_ORDER,
  EXTERNAL_ASSET_WORKBOOK_LAYOUT,
  FINAL_EXTERNAL_ASSET_WORKBOOK_LAYOUT,
  ExternalAssetWorkbookValidationError,
  validateExternalAssetRegistration,
  validateExternalAssetWorkbookMatrices
} from '../engine/scripts/lib/workbook/external-asset-registration.mjs';

const definitionByName = new Map(EXTERNAL_ASSET_WORKBOOK_LAYOUT.map((definition) => [definition.sheetName, definition]));
const finalDefinitionByName = new Map(
  FINAL_EXTERNAL_ASSET_WORKBOOK_LAYOUT.map((definition) => [definition.sheetName, definition])
);
const requiredAssetHeaders = ['资产ID', '资产名称', '制作说明'];
const duplicateNameQueueFixture = (overrides = {}) => ({
  apiPromptMode: false,
  builtinDefinition: {},
  conditionMatching: null,
  config: { sheetOrder: ['角色'], routes: { 角色: { outputFolder: '角色' } } },
  promptTemplates: { 角色: '' },
  recordsBySheet: new Map([['角色', [
    { assetId: 'CHAR-001-EP1', assetName: '林舟', productionNotes: '常服设定', rowNumber: 2 },
    { assetId: 'CHAR-002-EP1', assetName: '林舟', productionNotes: '雨夜设定', rowNumber: 3 }
  ]]]),
  referenceRedrawMode: false,
  resolveOutputFolder: () => path.resolve('输出', '资产图', '角色'),
  resolveRedrawOutputFolder: () => path.resolve('输出', '资产图', 'API重绘', '角色'),
  routeFingerprints: new Map([['角色', 'route-fingerprint']]),
  safeFilePart: (value) => value,
  selectedBuiltinBatch: null,
  skillRoot: path.resolve('.'),
  ...overrides
});
const workbook = ({
  formulasBySheet = {},
  headersBySheet = {},
  includeAnalysis = true,
  rowsBySheet = {},
  sheetOrder = null
} = {}) => {
  const names = sheetOrder ?? EXTERNAL_ASSET_WORKBOOK_LAYOUT
    .map((definition) => definition.sheetName)
    .filter((name) => includeAnalysis || name !== '剧本解析');
  return names.map((name) => ({
    name,
    rows: [headersBySheet[name] ?? definitionByName.get(name)?.headers ?? [], ...(rowsBySheet[name] ?? [])],
    formulas: [[], ...(formulasBySheet[name] ?? [])]
  }));
};

test('optional narrative columns import as external evidence without fabricating project quotes', () => {
  const parsed = validateExternalAssetWorkbookMatrices({ sheets: workbook({
    headersBySheet: { 道具: ['资产ID', '资产名称', '制作说明', '剧本设定', ...IMPORTANCE_HEADERS] },
    rowsBySheet: { 道具: [
      ['PROP-001-EP1', '铁钥匙', '铁制钥匙', '打开牢门', '核心', '已评估', '完成营救', '', '第 2 集第 3 场'],
      ['PROP-002-EP1', '背景扫帚', '竹扫帚', '闲置墙边', '次要', '已评估', '仅作背景', '', '第 1 集第 1 场']
    ] }
  }) });
  const value = parsed.assets.道具[0].importance;
  assert.equal(value.source, 'external'); assert.equal(value.level, 'core'); assert.equal(value.assessmentId, null);
  assert.deepEqual(value.evidenceLocations, []);
  assert.equal(parsed.assets.道具[1].importance.level, 'minor');
  assert.equal(parsed.assets.道具[1].importance.source, 'external');
  assert.equal(parsed.assets.道具[1].importance.assessmentId, null);
});

const defaultFinalRows = Object.freeze({
  角色资产: [['CHR-001-S07', '袁基', '太仆朝会礼服', '四十岁，沉稳克制。']],
  场景资产: [['ENV-001-S07', '洛阳宫城', '汉末宫城全景。']],
  群演资产: [['EXT-001-S07', '朝会百官', '着礼服列班。']],
  生物_怪兽: [['CRE-001-S07', '赤兔马', '高大神骏，赤红毛色。']],
  道具资产: [['PRP-001-S07', '传国玉玺', '白玉方玺，盘龙钮。']]
});

const finalWorkbook = ({
  formulasBySheet = {},
  headersBySheet = {},
  rowsBySheet = {},
  sheetOrder = null,
  titleRowsBySheet = {}
} = {}) => {
  const names = sheetOrder ?? FINAL_EXTERNAL_ASSET_WORKBOOK_LAYOUT.map(({ sheetName }) => sheetName);
  return names.map((name) => {
    const definition = finalDefinitionByName.get(name);
    const titleRows = titleRowsBySheet[name] ?? [[`${name}总表`], ['填写说明'], [], []];
    return {
      name,
      rows: [
        ...titleRows,
        headersBySheet[name] ?? definition?.coreHeaders ?? [],
        ...(rowsBySheet[name] ?? defaultFinalRows[name] ?? [])
      ],
      formulas: [
        ...titleRows.map(() => []),
        [],
        ...(formulasBySheet[name] ?? [])
      ]
    };
  });
};

test('external asset workbook accepts one populated asset sheet and blank optional sheets', () => {
  const result = validateExternalAssetWorkbookMatrices({
    sheets: workbook({
      rowsBySheet: {
        角色: [['CHAR-001-EP1', '林舟', '黑发青年，雨夜侦察装。']]
      }
    })
  });
  assert.equal(result.assetCount, 1);
  assert.deepEqual(result.assets.角色, [{
    assetId: 'CHAR-001-EP1', assetName: '林舟', productionNotes: '黑发青年，雨夜侦察装。', rowNumber: 2
  }]);
  assert.deepEqual(result.assets.世界观, undefined);
});

test('external asset workbook accepts no analysis sheet, minimal headers and ignored columns', () => {
  const headersBySheet = Object.fromEntries(EXTERNAL_ASSET_SHEET_ORDER.map((name) => [name, requiredAssetHeaders]));
  headersBySheet.角色 = [...requiredAssetHeaders, '任意备注'];
  const result = validateExternalAssetWorkbookMatrices({
    sheets: workbook({
      includeAnalysis: false,
      headersBySheet,
      rowsBySheet: {
        角色: [
          ['CHAR-001-EP1', '林舟（常服）', '常服设定', '不会登记'],
          ['CHAR-002-EP1', '林舟（雨衣）', '雨夜设定', '=NOW()']
        ]
      },
      formulasBySheet: {
        角色: [[], [null, null, null, '=NOW()']]
      }
    })
  });
  assert.equal(result.assetCount, 2);
  assert.deepEqual(result.assets.角色, [
    { assetId: 'CHAR-001-EP1', assetName: '林舟（常服）', productionNotes: '常服设定', rowNumber: 2 },
    { assetId: 'CHAR-002-EP1', assetName: '林舟（雨衣）', productionNotes: '雨夜设定', rowNumber: 3 }
  ]);
});

test('external asset workbook rejects missing, reordered, extra, or misplaced sheets', () => {
  const validNames = ['剧本解析', ...EXTERNAL_ASSET_SHEET_ORDER];
  const invalidOrders = [
    validNames.filter((name) => name !== '道具'),
    ['剧本解析', '生物', '角色', '群演', '场景', '道具'],
    [...validNames, '备注'],
    ['角色', '剧本解析', '生物', '群演', '场景', '道具']
  ];
  for (const sheetOrder of invalidOrders) {
    assert.throws(
      () => validateExternalAssetWorkbookMatrices({ sheets: workbook({ sheetOrder }) }),
      (error) => error instanceof ExternalAssetWorkbookValidationError
        && error.errors.some((item) => item.field === 'Sheet')
    );
  }
});

test('external asset workbook keeps strict analysis headers and fixed required asset headers', () => {
  assert.throws(
    () => validateExternalAssetWorkbookMatrices({
      sheets: workbook({ headersBySheet: { 剧本解析: ['说明', '内容'] } })
    }),
    (error) => error instanceof ExternalAssetWorkbookValidationError
      && error.errors.some((item) => item.sheetName === '剧本解析' && item.field === '表头')
  );
  assert.throws(
    () => validateExternalAssetWorkbookMatrices({
      sheets: workbook({ headersBySheet: { 角色: ['资产名称', '资产ID', '制作说明'] } })
    }),
    (error) => error instanceof ExternalAssetWorkbookValidationError
      && error.errors.some((item) => item.sheetName === '角色' && item.field === '表头')
  );
});

test('external asset workbook does not silently ignore rows populated only in trailing columns', () => {
  assert.throws(
    () => validateExternalAssetWorkbookMatrices({
      sheets: workbook({
        headersBySheet: { 角色: [...requiredAssetHeaders, '备注'] },
        rowsBySheet: { 角色: [['', '', '', '待补资产']] }
      })
    }),
    (error) => error instanceof ExternalAssetWorkbookValidationError
      && ['资产ID', '资产名称', '制作说明'].every((field) => error.errors.some((item) => item.field === field))
  );
});

test('final production workbook locates core headers after title rows and normalizes all five categories', () => {
  const result = validateExternalAssetWorkbookMatrices({ sheets: finalWorkbook() });
  assert.equal(result.assetCount, 5);
  assert.deepEqual(result.assets.角色, [{
    assetId: 'CHR-001-S07',
    assetName: '袁基【太仆朝会礼服】',
    productionNotes: '四十岁，沉稳克制。',
    rowNumber: 6
  }]);
  assert.deepEqual(result.assets.场景[0], {
    assetId: 'ENV-001-S07', assetName: '洛阳宫城', productionNotes: '汉末宫城全景。', rowNumber: 6
  });
  assert.deepEqual(result.assets.群演[0], {
    assetId: 'EXT-001-S07', assetName: '朝会百官', productionNotes: '着礼服列班。', rowNumber: 6
  });
  assert.deepEqual(result.assets.生物[0], {
    assetId: 'CRE-001-S07', assetName: '赤兔马', productionNotes: '高大神骏，赤红毛色。', rowNumber: 6
  });
  assert.deepEqual(result.assets.道具[0], {
    assetId: 'PRP-001-S07', assetName: '传国玉玺', productionNotes: '白玉方玺，盘龙钮。', rowNumber: 6
  });
});

test('final production workbook allows moved core columns and ignores auxiliary values and formulas', () => {
  const result = validateExternalAssetWorkbookMatrices({
    sheets: finalWorkbook({
      headersBySheet: {
        角色资产: ['性别', '服装类型', '资产ID', '制作说明', '角色主体', '出场集数'],
        道具资产: ['资产重要性', '视觉描述', '道具名称', '资产ID', '关联角色']
      },
      rowsBySheet: {
        角色资产: [['男', '大仆朝会礼服', 'CHR-002-S07', '五十八岁，老谋深算。', '袁隗', 'EP-1']],
        道具资产: [['A', '玄铁长枪，枪缨暗红。', '丈八蛇矛', 'PRP-002-S07', '张飞']]
      },
      formulasBySheet: {
        角色资产: [['=TODAY()', null, null, null, null, '=1+1']],
        道具资产: [[null, null, null, null, null]]
      }
    })
  });
  assert.deepEqual(result.assets.角色, [{
    assetId: 'CHR-002-S07',
    assetName: '袁隗【大仆朝会礼服】',
    productionNotes: '五十八岁，老谋深算。',
    rowNumber: 6
  }]);
  const { importance: propImportance, ...prop } = result.assets.道具[0];
  assert.deepEqual(prop, {
    assetId: 'PRP-002-S07',
    assetName: '丈八蛇矛',
    productionNotes: '玄铁长枪，枪缨暗红。',
    rowNumber: 6
  });
  assert.equal(Object.hasOwn(result.assets.角色[0], '性别'), false);
  assert.equal(propImportance.status, 'needs_review');
});

test('final production workbook rejects mixed, missing, extra, or reordered sheets', () => {
  const validNames = FINAL_EXTERNAL_ASSET_WORKBOOK_LAYOUT.map(({ sheetName }) => sheetName);
  const invalidOrders = [
    validNames.filter((name) => name !== '道具资产'),
    ['角色资产', '群演资产', '场景资产', '生物_怪兽', '道具资产'],
    [...validNames, '剧本解析'],
    ['角色资产', '场景资产', '群演资产', '生物', '道具资产']
  ];
  for (const sheetOrder of invalidOrders) {
    assert.throws(
      () => validateExternalAssetWorkbookMatrices({ sheets: finalWorkbook({ sheetOrder }) }),
      (error) => error instanceof ExternalAssetWorkbookValidationError
        && error.errors.some((item) => item.field === 'Sheet')
    );
  }
});

test('final production workbook requires one unique complete core header row', () => {
  const cases = [
    finalWorkbook({ headersBySheet: { 角色资产: ['资产ID', '角色主体', '制作说明'] } }),
    finalWorkbook({
      headersBySheet: {
        角色资产: ['资产ID', '角色主体', '服装类型', '制作说明', '角色主体']
      }
    }),
    finalWorkbook({
      rowsBySheet: {
        角色资产: [
          ['资产ID', '角色主体', '服装类型', '制作说明'],
          ...defaultFinalRows.角色资产
        ]
      }
    })
  ];
  for (const sheets of cases) {
    assert.throws(
      () => validateExternalAssetWorkbookMatrices({ sheets }),
      (error) => error instanceof ExternalAssetWorkbookValidationError
        && error.errors.some((item) => item.sheetName === '角色资产' && item.field === '表头')
    );
  }
});

test('final production workbook reports mapped formulas, empty core values, wrong IDs, and duplicate IDs', () => {
  assert.throws(
    () => validateExternalAssetWorkbookMatrices({
      sheets: finalWorkbook({
        rowsBySheet: {
          角色资产: [
            ['CRE-001-S07', '=A1', '', ''],
            ['CHR-003-S07', '完整角色', '常服', '说明']
          ],
          生物_怪兽: [['CHR-003-S07', '重复 ID 生物', '说明']]
        },
        formulasBySheet: { 角色资产: [[null, '=A1', null, null], []] }
      })
    }),
    (error) => {
      assert.ok(error instanceof ExternalAssetWorkbookValidationError);
      assert.ok(error.errors.some((item) => item.sheetName === '角色资产'
        && item.rowNumber === 6 && item.field === '角色主体' && item.reason === '不允许使用公式'));
      assert.ok(error.errors.some((item) => item.sheetName === '角色资产'
        && item.rowNumber === 6 && item.field === '服装类型'));
      assert.ok(error.errors.some((item) => item.sheetName === '角色资产'
        && item.rowNumber === 6 && item.field === '制作说明'));
      assert.ok(error.errors.some((item) => item.sheetName === '角色资产'
        && item.rowNumber === 6 && item.field === '资产ID'));
      assert.ok(error.errors.some((item) => item.sheetName === '生物_怪兽'
        && item.rowNumber === 6 && item.field === '资产ID'));
      return true;
    }
  );
});

test('final production workbook does not ignore rows populated only in auxiliary columns', () => {
  assert.throws(
    () => validateExternalAssetWorkbookMatrices({
      sheets: finalWorkbook({
        headersBySheet: {
          场景资产: ['资产ID', '场景名称', '制作说明', '资产重要性']
        },
        rowsBySheet: { 场景资产: [['', '', '', '']] },
        formulasBySheet: { 场景资产: [[null, null, null, '=NOW()']] }
      })
    }),
    (error) => error instanceof ExternalAssetWorkbookValidationError
      && ['资产ID', '场景名称', '制作说明'].every((field) => error.errors.some(
        (item) => item.sheetName === '场景资产' && item.rowNumber === 6 && item.field === field
      ))
  );
});

test('external asset workbook rejects the entire registration with every row error', () => {
  assert.throws(() => validateExternalAssetWorkbookMatrices({
    sheets: workbook({
      rowsBySheet: {
        角色: [
          ['CHAR-001-EP1', '林舟', '设定 A'],
          ['CHAR-001-EP1', '林舟', ''],
          ['CREATURE-001-EP1', '错误类别', '设定 B']
        ]
      }
    })
  }), (error) => {
    assert.ok(error instanceof ExternalAssetWorkbookValidationError);
    assert.ok(error.errors.some((item) => item.sheetName === '角色' && item.rowNumber === 3 && item.field === '制作说明'));
    assert.ok(error.errors.some((item) => item.sheetName === '角色' && item.rowNumber === 3 && item.field === '资产ID'));
    assert.ok(error.errors.some((item) => item.sheetName === '角色' && item.rowNumber === 4 && item.field === '资产ID'));
    return true;
  });
});

test('external asset workbook rejects an all-empty set of asset sheets', () => {
  assert.throws(() => validateExternalAssetWorkbookMatrices({ sheets: workbook() }), {
    code: 'EXTERNAL_ASSET_WORKBOOK_INVALID'
  });
});

test('external asset registration rejects duplicate names and duplicate IDs', () => {
  const registration = {
    version: 1,
    source: 'external-workbook',
    filename: '导演修改版.xlsx',
    sha256: 'a'.repeat(64),
    registeredAt: '2026-08-12T00:00:00.000Z',
    assetCount: 2,
    assets: {
      角色: [
        { assetId: 'CHAR-001-EP1', assetName: '林舟', productionNotes: '设定 A', rowNumber: 2 },
        { assetId: 'CHAR-002-EP1', assetName: '林舟', productionNotes: '设定 B', rowNumber: 3 }
      ],
      生物: [], 群演: [], 场景: [], 道具: []
    }
  };
  assert.equal(validateExternalAssetRegistration(registration), false);
  registration.assets.角色[1].assetName = '林舟（雨衣）';
  assert.equal(validateExternalAssetRegistration(registration), true);
  assert.equal(validateExternalAssetRegistration({ ...registration, assetCount: 1 }), false);
  assert.equal(validateExternalAssetRegistration({
    ...registration,
    assets: {
      ...registration.assets,
      角色: registration.assets.角色.map((record) => ({ ...record, assetId: 'CHAR-001-EP1' }))
    }
  }), false);
  const seasonalRegistration = {
    ...registration,
    assets: {
      ...registration.assets,
      角色: registration.assets.角色.map((record, index) => ({
        ...record,
        assetId: `CHR-${String(index + 1).padStart(3, '0')}-S07`
      }))
    }
  };
  assert.equal(validateExternalAssetRegistration(seasonalRegistration), true);
});

test('image queue rejects duplicate names for both internal and external sources', async () => {
  await assert.rejects(
    buildImageQueueItems(duplicateNameQueueFixture()),
    /角色正式资产存在重复资产名称：林舟/u
  );
  await assert.rejects(buildImageQueueItems(duplicateNameQueueFixture({ externalAssetSource: true })),
    /角色正式资产存在重复资产名称：林舟/u);
});

test('image queue accepts current formal asset IDs without an episode suffix', async () => {
  const cases = [
    ['角色', 'CHAR-001'],
    ['生物', 'CREATURE-001'],
    ['群演', 'CROWD-001'],
    ['场景', 'SCENE-001'],
    ['道具', 'PROP-001']
  ];
  for (const [sheetName, assetId] of cases) {
    const result = await buildImageQueueItems(duplicateNameQueueFixture({
      config: { sheetOrder: [sheetName], routes: { [sheetName]: { outputFolder: sheetName } } },
      externalAssetSource: true,
      promptTemplates: { [sheetName]: '' },
      recordsBySheet: new Map([[sheetName, [{
        assetId,
        assetName: `${sheetName}资产`,
        productionNotes: `${sheetName}制作说明`,
        rowNumber: 2
      }]]]),
      routeFingerprints: new Map([[sheetName, 'route-fingerprint']])
    }));
    assert.deepEqual(result.items.map((item) => item.key), [`${sheetName}:${assetId}`]);
  }
});

test('image queue preserves seasonal IDs only for explicitly enabled external sources', async () => {
  const recordsBySheet = new Map([['角色', [
    { assetId: 'CHR-001-S07', assetName: '袁基（常服）', productionNotes: '常服设定', rowNumber: 6 },
    { assetId: 'CHR-002-S07', assetName: '袁基（铠甲）', productionNotes: '甲胄设定', rowNumber: 7 }
  ]]]);
  await assert.rejects(
    buildImageQueueItems(duplicateNameQueueFixture({ recordsBySheet })),
    /资产ID格式错误：CHR-001-S07/u
  );
  const result = await buildImageQueueItems(duplicateNameQueueFixture({
    externalAssetSource: true,
    recordsBySheet
  }));
  assert.deepEqual(result.items.map(({ key, assetId }) => ({ key, assetId })), [
    { key: '角色:CHR-001-S07', assetId: 'CHR-001-S07' },
    { key: '角色:CHR-002-S07', assetId: 'CHR-002-S07' }
  ]);
  assert.notEqual(result.items[0].outputPath, result.items[1].outputPath);
  assert.notEqual(result.items[0].prompt, result.items[1].prompt);
});

test('rebuild batches use a new versioned output epoch while incremental batches keep canonical paths', async () => {
  const confirmedAt = '2026-08-25T10:00:00.000Z';
  const recordsBySheet = new Map([['角色', [
    { assetId: 'CHAR-001-EP1', assetName: '林舟（常服）', productionNotes: '常服设定', rowNumber: 2 }
  ]]]);
  const incremental = await buildImageQueueItems(duplicateNameQueueFixture({
    recordsBySheet,
    externalAssetSource: true,
    selectedBuiltinBatch: { completionPolicy: 'incremental', confirmedAt }
  }));
  const rebuild = await buildImageQueueItems(duplicateNameQueueFixture({
    recordsBySheet,
    externalAssetSource: true,
    selectedBuiltinBatch: { completionPolicy: 'rebuild', confirmedAt }
  }));
  assert.equal(incremental.items[0].outputPath.includes('重建版本'), false);
  assert.match(rebuild.items[0].outputPath, /\/重建版本\/[a-f0-9]{16}\//u);
  assert.notEqual(rebuild.items[0].outputPath, incremental.items[0].outputPath);
  assert.notEqual(rebuild.items[0].assetFingerprint, incremental.items[0].assetFingerprint);
  assert.notEqual(rebuild.items[0].inputFingerprint, incremental.items[0].inputFingerprint);
});

test('final production workbook records roundtrip into distinct queue identities and outputs', async () => {
  const parsed = validateExternalAssetWorkbookMatrices({ sheets: finalWorkbook() });
  const config = {
    sheetOrder: [...EXTERNAL_ASSET_SHEET_ORDER],
    routes: Object.fromEntries(EXTERNAL_ASSET_SHEET_ORDER.map((sheetName) => [
      sheetName,
      { outputFolder: sheetName }
    ]))
  };
  const result = await buildImageQueueItems(duplicateNameQueueFixture({
    config,
    externalAssetSource: true,
    promptTemplates: Object.fromEntries(EXTERNAL_ASSET_SHEET_ORDER.map((sheetName) => [sheetName, ''])),
    recordsBySheet: new Map(EXTERNAL_ASSET_SHEET_ORDER.map((sheetName) => [
      sheetName,
      parsed.assets[sheetName]
    ])),
    resolveOutputFolder: (folder) => path.resolve('输出', '资产图', folder),
    routeFingerprints: new Map(EXTERNAL_ASSET_SHEET_ORDER.map((sheetName) => [
      sheetName,
      `route-${sheetName}`
    ]))
  }));
  assert.deepEqual(result.items.map(({ key }) => key), [
    '角色:CHR-001-S07',
    '生物:CRE-001-S07',
    '群演:EXT-001-S07',
    '场景:ENV-001-S07',
    '道具:PRP-001-S07'
  ]);
  assert.equal(new Set(result.items.map(({ outputPath }) => outputPath)).size, 5);
  assert.equal(new Set(result.items.map(({ assetFingerprint }) => assetFingerprint)).size, 5);
  assert.equal(result.items.find(({ sheetName }) => sheetName === '角色').assetName, '袁基【太仆朝会礼服】');
  assert.equal(result.items.find(({ sheetName }) => sheetName === '道具').productionNotes, '白玉方玺，盘龙钮。');
});
