import { PROMPT_PRESET_ID_PATTERN } from './prompt-preset-state-contract.mjs';

export const DERIVATION_PRESET_FILE_KIND = 'ka-image-derivation-preset';
export const DERIVATION_ASPECT_RATIOS = Object.freeze(['auto', '1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3']);
const KEYS = ['id', 'version', 'title', 'instruction', 'outputPurpose', 'aspectRatio'];
const record = (value) => value && typeof value === 'object' && !Array.isArray(value);
const fail = (message) => { throw new Error(message); };

export function validateDerivationPreset(value) {
  if (!record(value) || Object.keys(value).some((key) => !KEYS.includes(key))
    || KEYS.some((key) => !Object.hasOwn(value, key))
    || typeof value.id !== 'string' || !PROMPT_PRESET_ID_PATTERN.test(value.id)
    || !Number.isSafeInteger(value.version) || value.version < 1) fail('衍生预设的稳定编号或版本无效');
  for (const [key, limit, label] of [['title', 160, '名称'], ['instruction', 30000, '处理指令'], ['outputPurpose', 80, '输出用途']]) {
    if (typeof value[key] !== 'string' || !value[key].trim() || value[key].length > limit) fail(`衍生预设${label}不能为空且不能超过 ${limit} 个字符`);
  }
  if (!DERIVATION_ASPECT_RATIOS.includes(value.aspectRatio)) fail('衍生预设画幅无效');
  return Object.fromEntries(KEYS.map((key) => [key, value[key]]));
}

export function validateDerivationPresets(value = []) {
  if (!Array.isArray(value) || value.length > 200) fail('每套预设最多保存 200 条衍生预设');
  const result = value.map(validateDerivationPreset);
  if (new Set(result.map((item) => item.id)).size !== result.length) fail('衍生预设稳定编号重复');
  if (new Set(result.map((item) => item.title.trim().toLocaleLowerCase('zh-CN'))).size !== result.length) fail('衍生预设名称重复，请先重命名');
  return result;
}

export function createDerivationPresetFile(preset) {
  return { kind: DERIVATION_PRESET_FILE_KIND, formatVersion: 1, preset: validateDerivationPreset(preset) };
}

export function parseDerivationPresetFile(text) {
  if (typeof text !== 'string' || new TextEncoder().encode(text).length > 128 * 1024) fail('衍生预设文件超过 128 KiB');
  let value;
  try { value = JSON.parse(text); } catch { fail('文件不是有效 JSON'); }
  if (!record(value) || Object.keys(value).some((key) => !['kind', 'formatVersion', 'preset'].includes(key))
    || value.kind !== DERIVATION_PRESET_FILE_KIND || value.formatVersion !== 1) fail('请选择有效的单条衍生预设文件');
  return validateDerivationPreset(value.preset);
}

// Same stable identity/name conflict rules as whole-preset exchange; projection is atomic.
export function planDerivationPresetImport(current, incoming) {
  const entries = validateDerivationPresets(current);
  const item = validateDerivationPreset(incoming);
  const idIndex = entries.findIndex((entry) => entry.id === item.id);
  const nameIndex = entries.findIndex((entry) => entry.title.trim().toLocaleLowerCase('zh-CN') === item.title.trim().toLocaleLowerCase('zh-CN'));
  if (idIndex >= 0 && nameIndex >= 0 && idIndex !== nameIndex) fail('稳定编号与名称分别命中两条预设，请先重命名再导入');
  const index = idIndex >= 0 ? idIndex : nameIndex;
  // Name matches keep the local stable identity so existing supplement groups remain attached.
  const replacement = index >= 0 ? { ...item, id: entries[index].id } : item;
  const same = index >= 0 && KEYS.every((key) => entries[index][key] === replacement[key]);
  const next = index < 0 ? [...entries, replacement] : entries.map((entry, i) => i === index ? replacement : entry);
  return { status: same ? 'same' : index < 0 ? 'new' : 'conflict', next: validateDerivationPresets(next), title: item.title };
}

export const DEFAULT_TURNAROUND_TEMPLATE = Object.freeze({
  id: 'character-turnaround', version: 1, title: '角色三视图', outputPurpose: '三视图', aspectRatio: '16:9',
  instruction: [
    '只使用唯一提供的参考图 1 作为视觉参考，不得读取或引入其他图片。',
    '',
    '目标：',
    '以参考图 1 中的人物为唯一角色，生成一张可用于后续制作的 16:9 横向角色三视图设定图。',
    '',
    '角色一致性：',
    '参考图 1 是脸部身份、五官比例、发型、发色、体型、服装设计、配色、材质、纹样、配饰与随身装备的最高视觉依据。三个视图必须是同一个人，不能出现换脸、年龄漂移、体型漂移、服装改款、颜色漂移、配饰增删或材质变化。',
    '',
    '构图与视角：',
    '从左到右固定展示正面全身、严格 90 度侧面全身、背面全身，固定三个且不多不少。三个人物采用自然中立站姿，头顶等高、身体比例一致、脚底在同一水平线上，完整展示头顶到鞋底，间距均匀，互不遮挡，不裁切。侧面必须是真正的正交侧视，不得画成三分之二侧面；背面必须完整显示后脑、背部服装结构与鞋后部。',
    '',
    '不可见部分补全：',
    '参考图 1 未展示的下半身、鞋履、侧面结构和背面结构，优先依据源图生成提示词补全。若仍无明确说明，只能沿用可见设计语言做最保守、最一致的结构延伸，不得新增叙事性装饰或重新设计角色。忽略源提示词中与本任务冲突的半身、近景、姿态、镜头和构图要求。',
    '',
    '画面要求：',
    '使用干净的纯白或极浅中性背景，均匀中性棚拍光，不添加场景、地面道具、文字、标签、尺寸线、边框、水印、额外头像、局部特写或第四个人物。优先保证角色一致性、全身完整性和服装结构可读性。输出一张完整 PNG。',
  ].join('\n'),
});

export const initialDerivationPresets = () => [{ ...DEFAULT_TURNAROUND_TEMPLATE }];
