import {
  EPISODE_CANDIDATE_CATEGORIES,
  EPISODE_CANDIDATE_CATEGORY_TOKENS
} from './episode-candidate-schema.mjs';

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
    const { firstEpisodeIndex, occurrenceFacts: assetOccurrenceFacts, ...sealedAsset } = asset;
    const assetId = `${EPISODE_CANDIDATE_CATEGORY_TOKENS[asset.category]}-${String(ordinal).padStart(3, '0')}-EP${firstEpisodeIndex}`;
    occurrenceFacts.push(...assetOccurrenceFacts.map((fact) => ({ assetId, ...fact })));
    return {
      ...sealedAsset,
      assetId
    };
  });
  return { assets, occurrenceFacts };
};
