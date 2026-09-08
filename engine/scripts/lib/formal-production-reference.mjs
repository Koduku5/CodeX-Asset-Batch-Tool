import { sha256, cleanText } from './pipeline-runtime/runtime-core.mjs';

export const formalProductionFingerprint = (asset) => sha256(JSON.stringify({
  assetId: cleanText(asset.assetId), assetName: cleanText(asset.assetName),
  productionNotes: cleanText(asset.productionNotes),
}));

export const formalReferenceInstruction = (number = 1) =>
  `图像 ${number} 是已确认参考造型：沿用同一实体的身份与基础形体，按本项制作说明制作目标造型。参考图不是目标成品，不得直接复制为输出。`;

export const validFormalReference = (value) => Boolean(value
  && /^visual-[a-f0-9-]+$/u.test(value.visualId ?? '')
  && /^img-[a-f0-9]{64}$/u.test(value.imageId ?? '')
  && /^[a-f0-9]{64}$/u.test(value.sha256 ?? '')
  && value.path === `cache/内置参考图/正式造型/${value.sha256}.png`
  && Number.isSafeInteger(value.size) && value.size > 0 && value.size <= 20 * 1024 * 1024);
