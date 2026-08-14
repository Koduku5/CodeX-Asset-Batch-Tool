import { COMMON_PROMPT } from './common-prompt.mjs';

const CATEGORY_RULES = Object.freeze({
  characters: '形成确定的人形阶段或年龄感、身体比例与体态轮廓、剧本已有的脸部识别锚点、发型或头部外观，以及从头到脚的服装款式、层次、配色、主要材质、鞋履和固定装备；没有依据时不固化普通面部细节。',
  creatures: '形成确定的生物类型、尺度、体态轮廓、头部与感官器官、躯干与肢体、运动方式、表面系统、稳定配色和关键识别结构；不得新增能力效果、独特器官或预写多套候选。',
  extras: '普通单人 NPC 形成符合岗位、功能和场合的完整体态与从头到脚外观范围，但不把普通面孔固化成专属身份；群体形成共同轮廓、体态或结构范围、制服或表面规律、稳定识别系统和必要成员差异。两者都不得预写固定候选数量。',
  scenes: '形成确定的空间性质与尺度、核心视觉主体、空间层次与位置关系、固定结构或陈设、统一材质配色、基础光照和稳定环境氛围；不写具体镜头构图。',
  props: '形成确定的尺度、轮廓、关键部件及连接关系、主要材质配色和影响外观的操作结构；载具、机甲、机械或独立服装按实际类型补齐结构与穿用关系。'
});

const fixedVisualInput = (request) => {
  const asset = request?.asset;
  const context = asset?.worldContext;
  const scope = context?.scope;
  const validFacts = Array.isArray(context?.relevantWorldFacts)
    && context.relevantWorldFacts.every((fact) => fact
      && typeof fact.factId === 'string' && fact.factId.startsWith('WF-')
      && typeof fact.item === 'string' && fact.item.trim()
      && typeof fact.content === 'string' && fact.content.trim()
      && typeof fact.containsStageBoundary === 'boolean'
      && Number.isInteger(fact.relevanceScore)
      && Array.isArray(fact.matchedBy)
      && fact.matchedBy.every((value) => typeof value === 'string' && value.trim()));
  if (!asset?.assetId || !CATEGORY_RULES[asset.category]
    || !context || context.version !== 1 || context.assetId !== asset.assetId
    || typeof context.globalFrame !== 'string' || !context.globalFrame.trim()
    || scope?.category !== asset.category
    || scope?.firstRequiredEpisode !== asset.firstRequiredEpisode
    || scope?.firstRequiredOrder !== asset.firstRequiredOrder
    || !validFacts) {
    throw new TypeError('视觉规格世界观上下文包无效');
  }
  return { requestToken: request.requestToken, asset };
};

export const visualSpecPrompt = (request) => `${COMMON_PROMPT}

本次唯一动作：依据脚本为当前一个正式视觉资产装填的世界观上下文包与资产事实，生成该资产的最终视觉规格。
- 当前输入结构、资产 ID、宏观世界框架、局部事实、召回理由和排序均由固定本地脚本生成；只使用下方 asset，不得读取项目文件、执行命令、调用工具、索取其他资产或改写输入结构。
- asset.worldContext.globalFrame 只提供宏观世界前提；relevantWorldFacts 是脚本从世界观事实库召回的局部约束。只采用与当前 asset.scriptSetting、faction 和视觉形态适用范围一致的事实；事实包含互斥阶段时只采用与当前资产一致的阶段，不得混合不同阶段。
- relevantWorldFacts 中的 factId、relevanceScore、matchedBy 和 retrievalSummary 只是脚本审计信息，不是故事事实，不写入 productionNotes 或 inferenceBasis。
- productionNotes 必须是脱离剧情上下文仍可直接交付美术或出图模型的完整、确定、风格中立视觉定义。只写可见、稳定且有助于辨识、复现或功能表达的结果；不写依据、设计过程、缺口、候选方案、镜头、构图、生成命令、风格标签、剧情动作或临时情绪，不用姓名和身份代替外观，不使用“可能、可以、或、任选”等未收敛表达。
- inferenceBasis 只解释实际补全如何受到世界观、环境、功能、身份层级和资源条件约束，区分明确事实、整体约束与最小补全；不复述完整剧本事实或制作说明，不新增身份、经历、能力、阵营、品牌、象征含义、神器功能或剧情结果。若没有发生推演，固定写“无需推演，制作说明均来自剧本明确设定”。
- 当前类别要求：${CATEGORY_RULES[request.asset.category]}
- 核心信息缺失时，只做形成一套明确、可制作、可复现方案所必需的最小补全，优先服从 worldContext 已确定的时代、地域、文化、势力、技术或法术水平、材料、气候和资源条件。
- assetId 与 requestToken 必须原样返回；processedCount 必须为 1。完成当前资产后立即停止。

固定输入：
${JSON.stringify(fixedVisualInput(request))}`;
