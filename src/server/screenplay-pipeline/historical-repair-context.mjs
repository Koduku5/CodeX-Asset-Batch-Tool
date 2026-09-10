import { fail } from './contracts.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';

const invalid = message => fail('EPISODE_REPAIR_HISTORICAL_SOURCE_INVALID', message);
const SHA = /^[a-f0-9]{64}$/u;
const same = (left, right) => left !== undefined && right !== undefined && jsonSha256(left) === jsonSha256(right);

// The caller supplies historical selectors. Only the frozen-series reader may
// turn them into verified text; the label "verified" is not trusted input.
export async function prepareHistoricalRepairContexts({ contexts, authority, document, previousRequest = null }) {
  if (!Array.isArray(contexts) || contexts.length > 128) invalid('历史修订补证必须是有界列表');
  if (!contexts.length) return {};
  const { snapshot, settings, readContext } = authority ?? {};
  if (!settings?.enabled || snapshot?.seriesId !== settings.seriesId || typeof readContext !== 'function') {
    invalid('历史修订补证需要本轮冻结系列快照与主机历史原文读取器');
  }
  const historicalBinding = { seriesId: settings.seriesId, seasonNumber: settings.seasonNumber,
    snapshotHash: jsonSha256(snapshot), authorityHash: snapshot.retrievalScope?.authorityHash ?? jsonSha256(snapshot) };
  const allowed = new Set(Object.values(snapshot.evidence ?? {}).map(quote => quote.sourceFingerprint));
  const historicalContextRequests = [...new Map(contexts.map(context => {
    if (!context || !SHA.test(context.sourceFingerprint ?? '') || !allowed.has(context.sourceFingerprint)
      || context.sourceFingerprint === document.sourceFingerprint
      || !Number.isSafeInteger(context.episodeIndex) || context.episodeIndex < 1
      || !Number.isSafeInteger(context.sceneIndex) || context.sceneIndex < 1
      || context.sourceKind && context.sourceKind !== 'historical'
      || context.text !== undefined && (typeof context.text !== 'string' || !context.text.trim())) {
      invalid('历史反证必须指向冻结快照中另一份来源的真实集场');
    }
    const selector = { sourceFingerprint: context.sourceFingerprint, episodeIndex: context.episodeIndex, sceneIndex: context.sceneIndex,
      ...(context.text !== undefined ? { text: context.text } : {}), ...(context.sourceSpan ? { sourceSpan: context.sourceSpan } : {}) };
    return [jsonSha256(selector), selector];
  })).values()];
  // A lost native response resumes the already verified, immutable historical
  // text even if the source archive has since become temporarily unavailable.
  if (previousRequest && same(previousRequest.historicalBinding, historicalBinding)
    && same(previousRequest.historicalContextRequests, historicalContextRequests)) {
    const { repairId, ...body } = previousRequest;
    if (repairId !== jsonSha256(body)) invalid('历史修订原请求的不可变指纹已变化');
    return { historicalBinding, historicalContextRequests,
      verifiedHistoricalContexts: structuredClone(previousRequest.verifiedHistoricalContexts) };
  }
  const verifiedHistoricalContexts = await Promise.all(historicalContextRequests.map(async selector => {
    const scene = await readContext({ ...selector, sourceKind: 'historical' });
    if (scene.sourceFingerprint !== selector.sourceFingerprint || scene.episodeIndex !== selector.episodeIndex
      || scene.sceneIndex !== selector.sceneIndex || typeof scene.text !== 'string'
      || !Number.isSafeInteger(scene.sourceSpan?.startByte) || !Number.isSafeInteger(scene.sourceSpan?.endByte)
      || scene.sourceSpan.endByte - scene.sourceSpan.startByte !== Buffer.byteLength(scene.text, 'utf8')) {
      invalid('历史主机读取结果与冻结来源位置不一致');
    }
    const text = selector.text ?? scene.text, start = scene.text.indexOf(text);
    if (start < 0 || scene.text.indexOf(text, start + 1) >= 0) invalid('历史反证引用必须在所选原文场景唯一定位');
    const startByte = scene.sourceSpan.startByte + Buffer.byteLength(scene.text.slice(0, start), 'utf8');
    const triggerQuote = { text, sourceSpan: { startByte, endByte: startByte + Buffer.byteLength(text, 'utf8') } };
    if (selector.sourceSpan && !same(selector.sourceSpan, triggerQuote.sourceSpan)) invalid('历史反证的来源字节范围不一致');
    return { sourceKind: 'historical', seriesId: settings.seriesId, snapshotHash: historicalBinding.snapshotHash,
      sourceFingerprint: scene.sourceFingerprint, episodeIndex: scene.episodeIndex, sceneIndex: scene.sceneIndex,
      sourceSpan: structuredClone(scene.sourceSpan), text: scene.text, triggerQuote };
  }));
  return { historicalBinding, historicalContextRequests, verifiedHistoricalContexts };
}
