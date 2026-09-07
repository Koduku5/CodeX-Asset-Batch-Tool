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
