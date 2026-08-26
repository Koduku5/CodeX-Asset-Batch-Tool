import { MAX_REVISION_PROMPT_CHARS } from "../constants.mjs";

export const CHARACTER_TURNAROUND_PRESET_ID = "character-turnaround";

const buildPrompt = ({ basePrompt }) => {
  const sourcePrompt = typeof basePrompt === "string" ? basePrompt.trim() : "";
  if (sourcePrompt.length > MAX_REVISION_PROMPT_CHARS) {
    throw new Error(`源图提示词超过 ${MAX_REVISION_PROMPT_CHARS} 字符`);
  }
  const prompt = [
    "这是内置图片衍生预设“角色三视图”第 1 版。",
    "只使用唯一提供的参考图 1 作为视觉参考，不得读取或引入其他图片。",
    "",
    "目标：",
    "以参考图 1 中的人物为唯一角色，生成一张可用于后续制作的 16:9 横向角色三视图设定图。",
    "",
    "角色一致性：",
    "参考图 1 是脸部身份、五官比例、发型、发色、体型、服装设计、配色、材质、纹样、配饰与随身装备的最高视觉依据。三个视图必须是同一个人，不能出现换脸、年龄漂移、体型漂移、服装改款、颜色漂移、配饰增删或材质变化。",
    "",
    "构图与视角：",
    "从左到右固定展示正面全身、严格 90 度侧面全身、背面全身，固定三个且不多不少。三个人物采用自然中立站姿，头顶等高、身体比例一致、脚底在同一水平线上，完整展示头顶到鞋底，间距均匀，互不遮挡，不裁切。侧面必须是真正的正交侧视，不得画成三分之二侧面；背面必须完整显示后脑、背部服装结构与鞋后部。",
    "",
    "不可见部分补全：",
    "参考图 1 未展示的下半身、鞋履、侧面结构和背面结构，优先依据下面的源图生成提示词补全。若仍无明确说明，只能沿用可见设计语言做最保守、最一致的结构延伸，不得新增叙事性装饰或重新设计角色。忽略源提示词中与本任务冲突的半身、近景、姿态、镜头和构图要求。",
    "",
    "源图生成提示词：",
    sourcePrompt || "（源图没有可用的生成提示词；请仅依据参考图做保守补全。）",
    "",
    "画面要求：",
    "使用干净的纯白或极浅中性背景，均匀中性棚拍光，不添加场景、地面道具、文字、标签、尺寸线、边框、水印、额外头像、局部特写或第四个人物。优先保证角色一致性、全身完整性和服装结构可读性。输出一张完整 PNG。",
  ].join("\n");
  if (prompt.length > MAX_REVISION_PROMPT_CHARS) {
    throw new Error(`图片衍生最终提示词超过 ${MAX_REVISION_PROMPT_CHARS} 字符`);
  }
  return prompt;
};

export const CHARACTER_TURNAROUND_PRESET_V1 = Object.freeze({
  id: CHARACTER_TURNAROUND_PRESET_ID,
  version: 1,
  title: "角色三视图",
  assetType: "characters",
  sourcePurpose: "primary",
  outputPurpose: "turnaround",
  description: "以选中的角色图为参考图 1，生成同一角色的正面、严格侧面和背面全身设定图。",
  acceptedSourceAssetTypes: Object.freeze(["characters"]),
  buildPrompt,
});

export const CHARACTER_TURNAROUND_PRESET = Object.freeze({
  ...CHARACTER_TURNAROUND_PRESET_V1,
  version: 2,
  acceptedSourceAssetTypes: Object.freeze(["characters", "external"]),
});
