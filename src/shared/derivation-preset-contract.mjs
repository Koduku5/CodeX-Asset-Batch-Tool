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
  instruction: '以所选角色主图为唯一视觉参考，生成同一角色的正面、严格 90 度侧面和背面全身三视图。三个视图从左至右排列，采用自然中立站姿，头顶等高、脚底同一水平线，完整展示头顶到鞋底。保持脸部身份、发型、体型、服装、颜色、材质及配饰一致。未显示的部分沿用可见设计做保守延伸，不重新设计角色。使用纯白或极浅中性背景、均匀中性光线，不添加文字、标签、边框、水印或额外视图。',
});

export const initialDerivationPresets = () => [{ ...DEFAULT_TURNAROUND_TEMPLATE }];
