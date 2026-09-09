import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { relative } from 'node:path';
import { escapesRoot } from './pipeline-task/contracts.mjs';
import { resolveProjectScreenplayRoot } from './project-storage/layout.mjs';
import { screenplayStoragePaths } from '../../engine/scripts/lib/project-storage-layout.mjs';
const MAX_ANALYSIS_RESUME_STATE_BYTES = 4 * 1024 * 1024;
// Read-only identity check permits deletion of interrupted historical projects.
const readDirectJsonState = async (projectRoot, target) => {
  try {
    const info = await lstat(target);
    if (!info.isFile() || info.isSymbolicLink()
      || info.size <= 0 || info.size > MAX_ANALYSIS_RESUME_STATE_BYTES) return null;
    const canonical = await realpath(target);
    if (escapesRoot(relative(projectRoot, canonical))) return null;
    const content = await readFile(canonical, 'utf8');
    if (Buffer.byteLength(content, 'utf8') !== info.size) return null;
    const value = JSON.parse(content);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
};

export const retiredAnalysisEpisode = async (projectRoot) => {
  const cacheRoot = await resolveProjectScreenplayRoot(projectRoot);
  const storage = screenplayStoragePaths(cacheRoot);
  const [progress, lock] = await Promise.all([
    readDirectJsonState(projectRoot, storage.readingProgress),
    readDirectJsonState(projectRoot, storage.pipelineLock)
  ]);
  const episode = progress?.currentEpisode;
  const token = progress?.currentSessionToken;
  const discovered = progress?.discoveredEpisodes;
  const completed = progress?.completedEpisodes;
  const validEpisodeLists = Array.isArray(discovered)
    && Array.isArray(completed)
    && discovered.length === new Set(discovered).size
    && completed.length === new Set(completed).size
    && discovered.every((value) => Number.isInteger(value) && value > 0)
    && completed.every((value) => discovered.includes(value));
  const firstIncompleteEpisode = validEpisodeLists
    ? discovered.find((value) => !completed.includes(value))
    : null;
  const exactToken = lock?.token === token;
  const resumedTokenHash = typeof token === 'string' && token.trim()
    ? createHash('sha256').update(token).digest('hex')
    : null;
  const interruptedRotation = typeof lock?.resumedFromTokenHash === 'string'
    && lock.resumedFromTokenHash === resumedTokenHash;
  return progress?.status === 'in_progress'
    && Number.isInteger(episode) && episode > 0
    && typeof token === 'string' && token.trim()
    && validEpisodeLists
    && firstIncompleteEpisode === episode
    && lock?.kind === 'analysis_episode'
    && lock?.key === `episode:${episode}`
    && lock?.protocolVersion === 2
    && lock?.leaseMode === 'durable'
    && (exactToken || interruptedRotation)
    ? episode
    : null;
};

