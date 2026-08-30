import { readEpisodeCandidateResult } from './episode-candidate-store.mjs';
import { readEpisodeExtractionState } from './episode-extraction-state.mjs';

export const readMergeBlockInputs = async (
  projectRoot,
  document,
  episodeIndexes
) => {
  const episodeStates = [];
  const candidateResults = [];
  for (const episodeIndex of episodeIndexes) {
    const state = await readEpisodeExtractionState(projectRoot, episodeIndex, document);
    if (state !== null) episodeStates.push(state);
    const candidates = await readEpisodeCandidateResult(projectRoot, episodeIndex, document);
    if (candidates !== null) candidateResults.push(candidates);
  }
  return Object.freeze({ episodeStates, candidateResults });
};
