// Deliberately authored UI samples, never production or model assessment evidence.
export const samples = [
  ['CHAR-001-EP1', '林舟（常服）', 'characters', 'core', 'assessed', '全剧视角人物，眉部旧伤是认出真实身份的关键。', '左眉疤痕、黑色立领和面部比例跨造型保持一致。', '林舟摘下帽子，左眉旧伤露了出来。', 3],
  ['CHAR-002-EP1', '林舟（白色礼服）', 'characters', 'important', 'assessed', '宴会潜入推动第二幕转折，与常服属于同一个人。', '只改变白色礼服、领带和鞋，不能重新设计面孔。', '他换上白色礼服，走进宴会厅。', 3],
  ['PROP-001-EP1', '旧钥匙（铜制）', 'props', 'core', 'assessed', '钥匙开启密室，揭示父亲留下的线索。', '半月刻纹需要在近景中清晰可辨；尺寸能被单手握持。', '钥匙柄的半月纹与密室门锁完全吻合。', 2],
  ['SCENE-001-EP1', '宴会厅（夜景）', 'scenes', 'general', 'needs_review', '目前只覆盖部分场次，需要确认后续是否再次成为关键地点。', '窗户、主楼梯与长桌位置固定，保留行动路线。', '林舟越过长桌，看见楼梯尽头的人影。', 2],
  ['CROWD-001-EP1', '门卫（制服）', 'extras', 'minor', 'assessed', '承担放行功能，无独立人物弧线。', '制服与场所统一，避免抢占主体视觉。', '门卫核对请柬后侧身放行。', 1],
  ['CREATURE-001-EP1', '白鸦（受伤）', 'creatures', null, 'failed', '演示：这一项评估中断，可以查看失败与重试反馈。', '需要补齐翅膀伤口的位置和尺度。', '白鸦收起受伤的左翼。', 1],
];
export function importanceFixture() {
  return { revision: 'demo-1', sourceFingerprint: 'a'.repeat(64), coveredEpisodes: [1, 2, 3], excelNeedsRefresh: true,
    failures: [{ message: '白鸦评估中断（演示）' }],
    assets: samples.map(([assetId, assetName, category, level, status, reason, focus, text, appearanceCount], i) => ({
      assetId, assetName, category, appearanceCount, appearanceCountLabel: '出场集数', sourceOrder: i + 1,
      importance: { level, status, reason, focus, tags: i < 3 ? ['身份／关系揭示'] : [], source: 'model', stale: status === 'needs_review' },
      evidence: [{ evidenceId: `sample-${i}`, location: `演示剧本 · 第 ${i % 3 + 1} 集第 ${i + 1} 场`, text }],
    })).sort((a, b) => (['core', 'important', 'general', 'minor'].indexOf(a.importance.level) + 1 || 9)
      - (['core', 'important', 'general', 'minor'].indexOf(b.importance.level) + 1 || 9)) };
}
export function identityFixture() {
  return { revision: 'demo-1', source: { filename: '交互展示样例.xlsx' }, pending: [
    { assetId: 'CREATURE-001-EP1', assetName: '白鸦（受伤）', sheetName: '生物', rowNumber: 3,
      reasons: ['“受伤”可能只是状态，尚未确认是否应作为独立造型'] },
  ], groups: [
    { entityId: 'linzhou', subjectName: '林舟', assetType: 'characters', defaultStyleId: 'demo-coat',
      defaultReason: '常服贯穿日常场景，礼服仅用于宴会潜入。', styles: [
        { galleryStyleId: 'demo-coat', name: '常服', assetId: 'CHAR-001-EP1' },
        { galleryStyleId: 'demo-suit', name: '白色礼服', assetId: 'CHAR-002-EP1' },
      ] },
    { entityId: 'key', subjectName: '旧钥匙', assetType: 'props', defaultStyleId: 'demo-key',
      defaultReason: '当前只确认铜制一种外观。', styles: [{ galleryStyleId: 'demo-key', name: '铜制', assetId: 'PROP-001-EP1' }] },
    { entityId: 'hall', subjectName: '宴会厅', assetType: 'scenes', defaultStyleId: null,
      defaultReason: '只出现夜景，缺少通常照明状态，暂不自动指定基础形态。', styles: [{ galleryStyleId: 'demo-hall', name: '夜景', assetId: 'SCENE-001-EP1' }] },
  ] };
}
