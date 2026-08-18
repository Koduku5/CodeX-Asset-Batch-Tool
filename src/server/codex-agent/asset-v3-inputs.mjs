import { lstat, readFile, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { isOutside } from './path-safety.mjs';
import { workerError } from './worker-errors.mjs';

const MAX_PACKAGE_BYTES = 16 * 1024 * 1024;
const FAMILY_ID = /^FAMILY-[0-9]{6}$/u;
const ENTITY_ID = /^ENTITY-[0-9]{6}$/u;
const RECALL_ID = /^RECALL-(?:characters|creatures|extras|scenes|props)-[0-9]{3}-[0-9]{3}$/u;

const readPackage = async (projectRoot, relative, label) => {
  const target = join(projectRoot, '.local', 'asset-v3-shadow', ...relative);
  try {
    const info = await lstat(target);
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > MAX_PACKAGE_BYTES) {
      throw new Error('unsafe V3 package');
    }
    const canonical = await realpath(target);
    if (isOutside(projectRoot, canonical)) throw new Error('V3 package escapes project root');
    const content = await readFile(canonical, 'utf8');
    if (Buffer.byteLength(content, 'utf8') !== info.size) throw new Error('V3 package changed while reading');
    const value = JSON.parse(content);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('V3 package must be object');
    return value;
  } catch (error) {
    throw workerError('ASSET_V3_INPUT_UNAVAILABLE', `${label}不可用`, error);
  }
};

const validRunId = (runId) => typeof runId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/u.test(runId);

export const readAssetV3IdentityInput = async (projectRoot, runId, familyId) => {
  if (!validRunId(runId) || !FAMILY_ID.test(familyId) || basename(familyId) !== familyId) {
    throw workerError('ASSET_V3_INPUT_INVALID', 'V3 身份输入标识无效');
  }
  const value = await readPackage(projectRoot, [runId, 'identity-inputs', `${familyId}.json`], 'V3 身份分区输入');
  if (value.familyId !== familyId || !Array.isArray(value.allMemberSubjectIds)
    || !Array.isArray(value.shards) || typeof value.inputSha256 !== 'string') {
    throw workerError('ASSET_V3_INPUT_INVALID', 'V3 身份分区输入结构无效');
  }
  return value;
};

export const readAssetV3VisualInput = async (projectRoot, runId, entityId) => {
  if (!validRunId(runId) || !ENTITY_ID.test(entityId) || basename(entityId) !== entityId) {
    throw workerError('ASSET_V3_INPUT_INVALID', 'V3 视觉输入标识无效');
  }
  const value = await readPackage(projectRoot, [runId, 'visual-inputs', `${entityId}.json`], 'V3 视觉形态输入');
  if (value.entityId !== entityId || !Array.isArray(value.appearanceIds)
    || !Array.isArray(value.timeline) || typeof value.inputSha256 !== 'string') {
    throw workerError('ASSET_V3_INPUT_INVALID', 'V3 视觉形态输入结构无效');
  }
  return value;
};

export const readAssetV3RecallAuditInput = async (projectRoot, runId, auditId) => {
  if (!validRunId(runId) || !RECALL_ID.test(auditId) || basename(auditId) !== auditId) {
    throw workerError('ASSET_V3_INPUT_INVALID', 'V3 召回审计输入标识无效');
  }
  const value = await readPackage(projectRoot, [runId, 'recall-audit-inputs', `${auditId}.json`], 'V3 召回审计输入');
  if (value.auditId !== auditId || !Array.isArray(value.familyIds)
    || !Array.isArray(value.families) || typeof value.inputSha256 !== 'string') {
    throw workerError('ASSET_V3_INPUT_INVALID', 'V3 召回审计输入结构无效');
  }
  return value;
};
