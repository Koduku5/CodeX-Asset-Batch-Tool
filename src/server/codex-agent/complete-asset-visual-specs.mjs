const CATEGORIES = new Set(['characters', 'creatures', 'extras', 'scenes', 'props']);
const REFERENCE_FILES = Object.freeze({
  characters: 'characters.md',
  creatures: 'creatures.md',
  extras: 'extras-npcs.md',
  scenes: 'scenes.md',
  props: 'props.md'
});
const ASSET_VISUAL_SPEC_SKILL_PATH = '.agents/skills/ka-asset-visual-specs/SKILL.md';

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
  if (!asset?.assetId || !CATEGORIES.has(asset.category)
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

export const visualSpecPrompt = (request) => {
  const input = fixedVisualInput(request);
  const referencePath = `.agents/skills/ka-asset-visual-specs/references/${REFERENCE_FILES[input.asset.category]}`;
  const readCommand = `Get-Content -LiteralPath '${ASSET_VISUAL_SPEC_SKILL_PATH}' -Raw; Get-Content -LiteralPath '${referencePath}' -Raw`;
  return `在生成任何回执前，必须先从头到尾完整读取并严格遵守 $ka-asset-visual-specs 及当前资产类别 reference。
必须实际执行下面这条只读命令；它会连续读取两份必需资源，只声称准备读取或已经读取不算完成：
${readCommand}
读取成功后，只处理下面这一个正式资产 JSON，并按本次调用提供的 output schema 返回最终结果。

<asset-json>
${JSON.stringify(input)}
</asset-json>`;
};
