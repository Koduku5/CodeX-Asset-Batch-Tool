import { lstat, readFile, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { canonicalSha256 } from '../../../engine/scripts/lib/pipeline_runtime.mjs';
import { coreferenceCachePaths } from '../../../engine/scripts/lib/asset-coreference-storage.mjs';
import { screenplayStoragePaths } from '../../../engine/scripts/lib/project-storage-layout.mjs';
import { resolveProjectScreenplayRoot } from '../project-storage/layout.mjs';
import { isOutside } from './path-safety.mjs';
import { workerError } from './worker-errors.mjs';


const MAX_JSON_BYTES = 16 * 1024 * 1024;
const CATEGORIES = new Set(['characters', 'creatures', 'extras', 'scenes', 'props']);
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const RESIDUAL_CASE_ID_PATTERN = /^RCASE-[a-f0-9]{16}$/u;

const readSafeJson = async (projectRoot, target, label) => {
  try {
    const info = await lstat(target);
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > MAX_JSON_BYTES) {
      throw new Error('unsafe JSON file');
    }
    const canonical = await realpath(target);
    if (isOutside(projectRoot, canonical)) throw new Error('JSON escapes project root');
    const content = await readFile(canonical, 'utf8');
    if (Buffer.byteLength(content, 'utf8') !== info.size) throw new Error('JSON changed while reading');
    return JSON.parse(content.replace(/^\uFEFF/u, ''));
  } catch (error) {
    throw workerError('ANALYSIS_INPUT_UNAVAILABLE', `${label}不可用`, error);
  }
};

export const readCoreferenceRules = async (projectRoot) => {
  const value = await readSafeJson(
    projectRoot, join(projectRoot, 'assets', '剧本分析', '候选召回规则.json'), '候选召回规则'
  );
  const retrieval = value?.retrieval;
  const semanticBridge = value?.semanticBridge;
  const residualTargeting = value?.residualTargeting;
  const retrievalFields = ['maxCaseCandidates', 'maxPostingSize'];
  const bridgeFields = ['maxComponentsPerPackage', 'maxGroupComponents'];
  const residualTargetingFields = [
    'maxTargetsPerCandidate',
    'maxFeaturePostingSize',
    'minRetrievalScore',
    'minSharedNameBigrams'
  ];
  const retrievalValid = Boolean(value && retrieval
    && Object.keys(retrieval).length === retrievalFields.length
    && retrievalFields.every((field) => Number.isInteger(retrieval[field]) && retrieval[field] >= 1)
    && retrieval.maxPostingSize <= retrieval.maxCaseCandidates);
  const legacyValid = value?.version === 3 && Object.keys(value).length === 2 && !semanticBridge;
  const bridgeValid = value?.version === 4 && Object.keys(value).length === 3 && semanticBridge
    && Object.keys(semanticBridge).length === bridgeFields.length
    && bridgeFields.every((field) => Number.isInteger(semanticBridge[field]) && semanticBridge[field] >= 2)
    && semanticBridge.maxGroupComponents <= semanticBridge.maxComponentsPerPackage;
  const boundedResidualValid = value?.version === 5 && Object.keys(value).length === 4
    && semanticBridge && residualTargeting
    && Object.keys(semanticBridge).length === bridgeFields.length
    && bridgeFields.every((field) => Number.isInteger(semanticBridge[field]) && semanticBridge[field] >= 2)
    && semanticBridge.maxGroupComponents <= semanticBridge.maxComponentsPerPackage
    && Object.keys(residualTargeting).length === residualTargetingFields.length
    && residualTargetingFields.every(
      (field) => Number.isInteger(residualTargeting[field]) && residualTargeting[field] >= 1
    )
    && residualTargeting.maxTargetsPerCandidate <= residualTargeting.maxFeaturePostingSize
    && residualTargeting.minRetrievalScore <= 100;
  if (!retrievalValid || (!legacyValid && !bridgeValid && !boundedResidualValid)) {
    throw workerError('ANALYSIS_INPUT_INVALID', '候选召回规则无效');
  }
  return Object.freeze({
    retrieval: Object.freeze({ ...retrieval }),
    semanticBridge: (bridgeValid || boundedResidualValid)
      ? Object.freeze({ ...semanticBridge }) : null,
    residualTargeting: boundedResidualValid ? Object.freeze({ ...residualTargeting }) : null
  });
};

export const readEpisodeCandidateInput = async (projectRoot, episode) => {
  const cacheRoot = await resolveProjectScreenplayRoot(projectRoot);
  const storage = screenplayStoragePaths(cacheRoot);
  const raw = await readSafeJson(
    projectRoot, join(storage.episodeOriginals, `第${String(episode).padStart(3, '0')}集.json`),
    `第 ${episode} 集原文`
  );
  if (raw?.episode !== episode || typeof raw.source !== 'string' || !Array.isArray(raw.blocks)
    || !raw.blocks.length || raw.blocks.some((block) => typeof block?.blockId !== 'string')) {
    throw workerError('ANALYSIS_INPUT_INVALID', `第 ${episode} 集原文结构无效`);
  }
  return Object.freeze({ raw, blockIds: Object.freeze(raw.blocks.map((block) => block.blockId)) });
};

export const readCoreferenceCase = async (projectRoot, descriptor) => {
  if (!descriptor || typeof descriptor !== 'object'
    || !/^CASE-[a-f0-9]{16}$/u.test(descriptor.caseId)
    || basename(descriptor.filename) !== descriptor.filename
    || descriptor.filename !== `${descriptor.caseId}.json`
    || !Number.isInteger(descriptor.candidateCount) || descriptor.candidateCount < 2
    || !CATEGORIES.has(descriptor.category) || !SHA256_PATTERN.test(descriptor.caseSha256)) {
    throw workerError('ANALYSIS_INPUT_INVALID', '身份与视觉形态案件清单无效');
  }
  const cacheRoot = await resolveProjectScreenplayRoot(projectRoot);
  const paths = coreferenceCachePaths(cacheRoot);
  const value = await readSafeJson(
    projectRoot, join(paths.resolverInputs, descriptor.filename), `身份与视觉形态案件 ${descriptor.caseId}`
  );
  if (value?.schemaVersion !== 5 || value?.caseId !== descriptor.caseId || !Array.isArray(value.candidates)
    || value.candidates.length !== descriptor.candidateCount
    || canonicalSha256(value) !== descriptor.caseSha256) {
    throw workerError('ANALYSIS_INPUT_INVALID', `身份与视觉形态案件 ${descriptor.caseId} 结构无效`);
  }
  return value;
};

export const readSemanticBridgePackage = async (projectRoot, descriptor) => {
  if (!descriptor || typeof descriptor !== 'object'
    || !/^BRIDGE-[a-f0-9]{16}$/u.test(descriptor.bridgeId)
    || basename(descriptor.filename) !== descriptor.filename
    || descriptor.filename !== `${descriptor.bridgeId}.json`
    || !['subjects', 'props'].includes(descriptor.bucket)
    || !Number.isInteger(descriptor.componentCount) || descriptor.componentCount < 2
    || !SHA256_PATTERN.test(descriptor.bridgeSha256)) {
    throw workerError('ANALYSIS_INPUT_INVALID', '语义补漏案件清单无效');
  }
  const cacheRoot = await resolveProjectScreenplayRoot(projectRoot);
  const paths = coreferenceCachePaths(cacheRoot);
  const value = await readSafeJson(
    projectRoot,
    join(paths.scoutInputs, descriptor.filename),
    `语义补漏案件 ${descriptor.bridgeId}`
  );
  if (value?.schemaVersion !== 2 || value?.bridgeId !== descriptor.bridgeId || value.bucket !== descriptor.bucket
    || !Number.isInteger(value.maxGroupComponents) || value.maxGroupComponents < 2
    || !Array.isArray(value.components) || value.components.length !== descriptor.componentCount
    || !Array.isArray(value.identityFacts)
    || canonicalSha256(value) !== descriptor.bridgeSha256) {
    throw workerError('ANALYSIS_INPUT_INVALID', `语义补漏案件 ${descriptor.bridgeId} 结构无效`);
  }
  return value;
};

export const readResidualCase = async (projectRoot, descriptor) => {
  if (!descriptor || typeof descriptor !== 'object'
    || !RESIDUAL_CASE_ID_PATTERN.test(descriptor.caseId)
    || typeof descriptor.filename !== 'string'
    || basename(descriptor.filename) !== descriptor.filename
    || descriptor.filename !== `${descriptor.caseId}.json`
    || descriptor.round !== 1
    || !Number.isInteger(descriptor.candidateCount) || descriptor.candidateCount < 2
    || !CATEGORIES.has(descriptor.category) || !SHA256_PATTERN.test(descriptor.caseSha256)) {
    throw workerError('ANALYSIS_INPUT_INVALID', '第二轮身份与视觉形态案件清单无效');
  }
  const cacheRoot = await resolveProjectScreenplayRoot(projectRoot);
  const paths = coreferenceCachePaths(cacheRoot);
  const value = await readSafeJson(
    projectRoot,
    join(paths.residualResolverInputs, descriptor.filename),
    `第二轮身份与视觉形态案件 ${descriptor.caseId}`
  );
  if (value?.schemaVersion !== 6 || value?.round !== 1
    || value?.caseId !== descriptor.caseId || value?.category !== descriptor.category
    || !SHA256_PATTERN.test(value?.firstRoundFingerprint)
    || !Array.isArray(value.candidates)
    || value.candidates.length !== descriptor.candidateCount
    || canonicalSha256(value) !== descriptor.caseSha256) {
    throw workerError(
      'ANALYSIS_INPUT_INVALID',
      `第二轮身份与视觉形态案件 ${descriptor.caseId} 结构无效`
    );
  }
  return value;
};
