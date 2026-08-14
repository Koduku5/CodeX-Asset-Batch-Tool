import { lstat, readFile, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { canonicalSha256 } from '../../../engine/scripts/lib/pipeline_runtime.mjs';
import { resolveProjectScreenplayRoot } from '../project-storage/layout.mjs';
import { isOutside } from './path-safety.mjs';
import { workerError } from './worker-errors.mjs';


const MAX_JSON_BYTES = 16 * 1024 * 1024;
const CATEGORIES = new Set(['characters', 'creatures', 'extras', 'scenes', 'props']);
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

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
  const fields = ['presenceValues', 'explicitRelations'];
  if (!value || value.version !== 2
    || fields.some((field) => !Array.isArray(value[field]) || !value[field].length)) {
    throw workerError('ANALYSIS_INPUT_INVALID', '候选召回规则无效');
  }
  return Object.freeze(Object.fromEntries(fields.map((field) => [field, Object.freeze([...value[field]])])));
};

export const readEpisodeCandidateInput = async (projectRoot, episode) => {
  const cacheRoot = await resolveProjectScreenplayRoot(projectRoot);
  const raw = await readSafeJson(
    projectRoot, join(cacheRoot, '单集原文', `第${String(episode).padStart(3, '0')}集.json`),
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
  const value = await readSafeJson(
    projectRoot, join(cacheRoot, '身份案件', descriptor.filename), `身份与视觉形态案件 ${descriptor.caseId}`
  );
  if (value?.caseId !== descriptor.caseId || !Array.isArray(value.candidates)
    || value.candidates.length !== descriptor.candidateCount
    || canonicalSha256(value) !== descriptor.caseSha256) {
    throw workerError('ANALYSIS_INPUT_INVALID', `身份与视觉形态案件 ${descriptor.caseId} 结构无效`);
  }
  return value;
};
