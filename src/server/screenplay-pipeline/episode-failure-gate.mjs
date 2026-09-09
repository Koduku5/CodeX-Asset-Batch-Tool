import { fail } from './contracts.mjs';
import { readEpisodeExtractionStates } from './episode-extraction-state.mjs';

export const episodeHasUnresolvedFailure = state => state && !['succeeded', 'cancelled'].includes(state.status)
  && (['waiting_user_disposition', 'reconciling_outcome', 'failed_confirmed'].includes(state.status)
    || state.lastFailure != null);

export async function assertEpisodeQueueOpen(projectRoot, document, episodeIndex) {
  const states = await readEpisodeExtractionStates(projectRoot, document);
  if (states.some(state => state.episodeIndex !== episodeIndex && episodeHasUnresolvedFailure(state))) {
    fail('EPISODE_QUEUE_BLOCKED', '前面的提取失败尚未解决，后续剧集保持排队');
  }
}
