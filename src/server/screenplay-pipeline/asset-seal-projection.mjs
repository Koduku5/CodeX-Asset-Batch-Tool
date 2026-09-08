import {
  EPISODE_CANDIDATE_CATEGORIES,
  EPISODE_CANDIDATE_CATEGORY_TOKENS
} from './episode-candidate-schema.mjs';
import { fail } from './contracts.mjs';

// The suffix names the visual's origin, not the season currently using it.
// Older libraries did not store sourceSeasonNumber, but their season usages
// still identify the earliest publication without parsing a public asset ID.
export const sourceSeasonForIdentity = (identity, { seasonNumber, snapshot } = {}) => {
  if (seasonNumber == null) return null;
  if (!Number.isSafeInteger(seasonNumber) || seasonNumber < 1 || seasonNumber > 10000) {
    fail('SERIES_SNAPSHOT_INVALID', '本季编号缺少有效季号');
  }
  if (identity?.decision !== 'reuse') return seasonNumber;
  const visual = snapshot?.visuals.find((item) => item.visualId === identity.visualId
    && item.version === identity.visualVersion && item.entityId === identity.entityId);
  if (!visual) fail('SERIES_VISUAL_INVALID', '复用编号缺少已确认的来源视觉');
  const origin = visual.sourceSeasonNumber ?? Math.min(...(snapshot.seasons ?? [])
    .filter((season) => season.assets.some((asset) => asset.visualId === visual.visualId))
    .map((season) => season.seasonNumber));
  if (!Number.isSafeInteger(origin) || origin < 1 || origin > seasonNumber) {
    fail('SERIES_VISUAL_INVALID', '复用资产来源季无法确认，请核对系列来源');
  }
  return origin;
};

export const occurrenceFactsForCandidates = (candidates) => {
  const facts = candidates.flatMap((candidate) => candidate.occurrenceFacts.map((fact) => ({
    episodeIndex: candidate.episodeIndex,
    sceneIndex: fact.sceneIndex,
    sourceStartByte: fact.sourceSpan.startByte,
    sourceEndByte: fact.sourceSpan.endByte,
    text: fact.text.normalize('NFC').trim()
  }))).filter(({ text }) => Boolean(text)).sort((left, right) => (
    left.episodeIndex - right.episodeIndex
    || left.sceneIndex - right.sceneIndex
    || left.sourceStartByte - right.sourceStartByte
    || left.sourceEndByte - right.sourceEndByte
  ));
  const seen = new Set();
  return facts.flatMap(({
    sourceStartByte: _sourceStartByte,
    sourceEndByte: _sourceEndByte,
    ...fact
  }) => {
    const key = `${fact.episodeIndex}\0${fact.sceneIndex}\0${fact.text}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [fact];
  });
};

export const allocateFormalAssetPublication = (plan) => {
  const nextByCategory = new Map(
    EPISODE_CANDIDATE_CATEGORIES.map((category) => [category, 1])
  );
  const occurrenceFacts = [];
  const assets = plan.map((asset) => {
    const ordinal = nextByCategory.get(asset.category);
    nextByCategory.set(asset.category, ordinal + 1);
    const { firstEpisodeIndex, sourceSeasonNumber, occurrenceFacts: assetOccurrenceFacts, ...sealedAsset } = asset;
    const suffix = sourceSeasonNumber == null ? '' : `-S${String(sourceSeasonNumber).padStart(2, '0')}`;
    const assetId = `${EPISODE_CANDIDATE_CATEGORY_TOKENS[asset.category]}-${String(ordinal).padStart(3, '0')}-EP${firstEpisodeIndex}${suffix}`;
    occurrenceFacts.push(...assetOccurrenceFacts.map((fact) => ({ assetId, ...fact })));
    return {
      ...sealedAsset,
      assetId
    };
  });
  return { assets, occurrenceFacts };
};
