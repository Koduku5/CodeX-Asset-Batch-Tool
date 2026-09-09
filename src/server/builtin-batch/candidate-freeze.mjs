import { join } from 'node:path';

import {
  readFrozenCandidateSnapshot
} from '../../../engine/scripts/lib/image_queue_candidate_snapshot.mjs';
import {
  screenplayStoragePaths
} from '../../../engine/scripts/lib/project-storage-layout.mjs';
import { resolveProjectScreenplayRoot } from '../project-storage/layout.mjs';
import { runFixedBuildQueue } from '../prompt-branch-classification/queue-builder.mjs';
import { resolveSoftwareScriptFile } from '../software-runtime-layout.mjs';
import { DEFAULT_ANALYSIS_CONCURRENCY } from '../codex-runtime-config.mjs';

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

const fail = (message) => {
  const error = new Error(message);
  error.code = 'FROZEN_CANDIDATE_SNAPSHOT_MISMATCH';
  throw error;
};

export const freezeBuiltinGenerationCandidates = async ({
  projectRoot,
  softwareScriptsRoot,
  pendingRunId,
  preset,
  batchFingerprint,
  createdAt,
  analysisConcurrency = DEFAULT_ANALYSIS_CONCURRENCY,
  signal = null,
  runBuildQueue = runFixedBuildQueue,
  readSnapshot = readFrozenCandidateSnapshot
}) => {
  if (typeof runBuildQueue !== 'function' || typeof readSnapshot !== 'function') {
    throw new TypeError('candidate freeze dependencies are invalid');
  }
  const freezeCandidateRequest = {
    version: 1,
    runId: pendingRunId,
    batchConfirmedAt: preset.confirmedAt,
    batchFingerprint,
    completionPolicy: preset.completionPolicy,
    generationLimit: preset.generationLimit,
    enabledSheets: [...preset.enabledSheets],
    analysisConcurrency,
    createdAt
  };
  await runBuildQueue({
    projectRoot,
    nodeRunner: await resolveSoftwareScriptFile(softwareScriptsRoot, ['commands', 'node.ps1']),
    buildScript: await resolveSoftwareScriptFile(
      softwareScriptsRoot,
      ['pipeline', 'build_image_queue.mjs']
    ),
    catalogPath: join(projectRoot, 'assets', '图片生成', 'prompts', 'catalog.json'),
    signal,
    freezeCandidateRequest,
    explicitBuiltinPreset: preset
  });
  const cacheRoot = await resolveProjectScreenplayRoot(projectRoot);
  const snapshot = await readSnapshot({
    builtinGenerationRoot: screenplayStoragePaths(cacheRoot).builtinGeneration,
    runId: pendingRunId
  });
  if (snapshot.runId !== freezeCandidateRequest.runId
    || snapshot.batchConfirmedAt !== freezeCandidateRequest.batchConfirmedAt
    || snapshot.batchFingerprint !== freezeCandidateRequest.batchFingerprint
    || snapshot.completionPolicy !== freezeCandidateRequest.completionPolicy
    || snapshot.generationLimit !== freezeCandidateRequest.generationLimit
    || JSON.stringify(snapshot.enabledSheets) !== JSON.stringify(freezeCandidateRequest.enabledSheets)
    || snapshot.analysisConcurrency !== freezeCandidateRequest.analysisConcurrency
    || snapshot.createdAt !== freezeCandidateRequest.createdAt
    || !SHA256_PATTERN.test(snapshot.candidateFingerprint)) {
    fail('冻结候选快照没有绑定点击 rebuild 时的完整配置');
  }
  return snapshot;
};
