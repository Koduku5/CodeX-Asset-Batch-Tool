import { hasExactKeys } from '../pipeline_runtime.mjs';
import { productInstruction } from './product-contracts.mjs';

export const STYLE_SPECIFICATIONS = Object.freeze({
  characters: '人物造型主图：完整展示服装、面部和发型，保持人物身份与身体比例。',
  creatures: '生物形态主图：完整展示形体、体表和关键解剖特征，保持同一生物身份。',
  extras: '群演造型主图：展示同一群体的服装与外观设计，保持群体构成和视觉身份。',
  props: '道具造型主图：清楚展示整体轮廓、结构、材质与功能部件，保持对象身份。',
  scenes: '场景造型主图：清楚展示空间布局、建筑与环境变化，保持地点身份和空间关系。'
});

export function validateStyleTargetSnapshot(value) {
  if (!hasExactKeys(value, ['galleryStyleId', 'entityId', 'name', 'description', 'assetType',
    'formalAssetId', 'identityInstruction', 'categorySpecification'])
    || !/^style-[a-f0-9]{32}$/u.test(value.galleryStyleId)
    || typeof value.entityId !== 'string' || !value.entityId.trim() || value.entityId.length > 256
    || typeof value.name !== 'string' || !value.name.trim() || value.name.length > 500
    || typeof value.description !== 'string' || value.description.length > 65536
    || !(value.formalAssetId === null || typeof value.formalAssetId === 'string' && value.formalAssetId.trim())
    || !STYLE_SPECIFICATIONS[value.assetType]
    || value.categorySpecification !== STYLE_SPECIFICATIONS[value.assetType]
    || productInstruction(value.identityInstruction) !== value.identityInstruction) {
    throw new Error('目标造型冻结设定无效');
  }
  return Object.freeze({ ...value });
}

export function buildStyleTargetPrompt({ targetSnapshot, revisionInstruction, parameters }) {
  const target = validateStyleTargetSnapshot(targetSnapshot);
  return ['根据唯一提供的选定参考图片，制作目标造型的独立主图。',
    `目标造型：${target.name}`, `身份延续要求：${target.identityInstruction}`,
    `目标生产设定：${target.description || '采用下述目标变化要求。'}`,
    `本次目标变化：${productInstruction(revisionInstruction)}`,
    '本次目标变化优先；只延续未要求改变的身份特征，不延续参考图中被替换的服装、材质或环境状态。',
    target.categorySpecification,
    parameters.aspectRatio === 'auto' ? '画幅按类别规格与目标要求确定。' : `目标画幅比例：${parameters.aspectRatio}。`,
    '输出一张完整 PNG。'].join('\n');
}
