import { readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { screenplayPipelinePaths } from './contracts.mjs';

const EPISODE_RESULT = /^第[0-9]{4,}集\.json$/u;

/**
 * Remove only artifacts owned by a screenplay analysis attempt. The frozen
 * source, external/current formal assets and image history deliberately stay
 * intact. This makes "放弃结果并从头开始" a real fresh extraction rather
 * than a lifecycle flag change that silently reuses old candidate state.
 */
export const resetScreenplayAnalysisArtifacts = async (projectRoot) => {
  const paths = screenplayPipelinePaths(projectRoot);
  let entries = [];
  try {
    entries = await readdir(paths.coreferenceCandidates, { withFileTypes: true });
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  await Promise.all(entries
    .filter(entry => entry.isFile() && EPISODE_RESULT.test(entry.name))
    .map(entry => rm(join(paths.coreferenceCandidates, entry.name), { force: true })));

  // Per-episode journals and claims are never valid input for a new run.
  await rm(join(paths.coreferenceCandidates, '.episode-extractions'), { recursive: true, force: true });

  // A review draft is projected onto candidate IDs. Keeping it would make the
  // first new directory attempt look like a stale source and block the run.
  await Promise.all([
    rm(paths.identityReviewCurrent, { force: true }),
    rm(paths.identityReviewRevisions, { recursive: true, force: true }),
    rm(paths.identityReviewStaging, { recursive: true, force: true }),
    rm(paths.identityReviewJournal, { force: true }),
    rm(paths.identitySealCurrent, { force: true }),
    rm(paths.identitySealRevisions, { recursive: true, force: true }),
    rm(paths.identitySealPrecommit, { force: true }),
    rm(paths.coreferenceMergeBlocks, { recursive: true, force: true }),
    rm(paths.coreferencePartitions, { recursive: true, force: true }),
    rm(join(dirname(paths.formalAssets), 'directory-importance.json'), { force: true }),
    // A restart is a fresh analysis attempt.  Do not carry the previous
    // attempt's frozen model/reasoning selection into it: the current runtime
    // controls are read and frozen again when the new attempt starts.  Keeping
    // this file made a cancelled run silently continue with an older, slower
    // profile even after the user changed the model or effort.
    rm(join(dirname(paths.formalAssets), 'directory-runtime.json'), { force: true }),
  ]);
};
