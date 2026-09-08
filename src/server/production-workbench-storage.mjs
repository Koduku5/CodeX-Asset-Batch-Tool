import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { projectOwnerPath } from '../../engine/scripts/lib/project-storage-layout.mjs';
import { readIdentityJson } from './asset-identity-storage.mjs';
import { ensureSafeDirectory, assertSafePath } from './gallery/path-safety.mjs';
import { writeJsonFileAtomic } from './storage/atomic-json-file.mjs';
import { ScreenplayPipelineError } from './screenplay-pipeline/contracts.mjs';

export const productionDigest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const productionError = (code, message, status = 409) => Object.assign(new ScreenplayPipelineError(code, message), { status });
export const productionRoot = (projectRoot) => join(projectOwnerPath(projectRoot, 'screenplay'), 'production-workbench');
export const productionAuthority = (data) => data.sourceKind === 'external'
  ? `external:${data.formalRevision}:${data.externalRegistration?.registeredAt ?? ''}:${data.externalRegistration?.sha256 ?? ''}`
  : `screenplay:${data.sourceFingerprint ?? data.formalRevision ?? 'empty'}`;
const statePath = (root) => join(productionRoot(root), 'current.json');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export const productionBasisRoot = (root, basisId) => {
  if (!UUID.test(basisId ?? '')) throw productionError('PRODUCTION_CONTENT_INVALID', '制作内容生成记录无效');
  return join(productionRoot(root), 'generations', basisId);
};

export async function readProductionContent(root) {
  const { value } = await readIdentityJson(root, statePath(root));
  if (!value) return null;
  const { hash, ...payload } = value;
  if (payload.version !== 1 || !UUID.test(payload.revision ?? '')
    || typeof payload.authority !== 'string' || !payload.notes || !payload.operations
    || !Array.isArray(payload.generations) || hash !== productionDigest(payload)) {
    throw productionError('PRODUCTION_CONTENT_INVALID', '已保存的制作内容校验失败，请恢复原文件');
  }
  return payload;
}

// Callers serialize mutations with the identity-review owner lock. Read-only
// projections never initialize content or alter the current formal catalog.
export async function writeProductionContent(root, state) {
  const payload = { ...structuredClone(state), revision: randomUUID() };
  await ensureSafeDirectory(root, productionRoot(root));
  await assertSafePath(root, statePath(root), { type: 'file', mayBeMissing: true });
  await writeJsonFileAtomic(statePath(root), { ...payload, hash: productionDigest(payload) });
  return payload;
}

export const initialProductionContent = (data) => ({ version: 1, authority: productionAuthority(data),
  revision: randomUUID(), world: null, notes: {}, job: null, generations: [], operations: {} });

export async function writeProductionBasis(root, basis) {
  const targetRoot = productionBasisRoot(root, basis.basisId);
  await ensureSafeDirectory(root, targetRoot);
  const target = join(targetRoot, 'basis.json');
  const existing = await readIdentityJson(root, target);
  if (existing.exists) throw productionError('PRODUCTION_BASIS_CONFLICT', '制作内容生成基准已经存在');
  await writeJsonFileAtomic(target, { ...basis, hash: productionDigest(basis) });
}

export async function readProductionBasis(root, basisId) {
  const { value } = await readIdentityJson(root, join(productionBasisRoot(root, basisId), 'basis.json'));
  if (!value) throw productionError('PRODUCTION_BASIS_MISSING', '制作内容生成基准缺失');
  const { hash, ...basis } = value;
  if (basis.basisId !== basisId || hash !== productionDigest(basis)) {
    throw productionError('PRODUCTION_BASIS_INVALID', '制作内容生成基准校验失败');
  }
  return basis;
}

export const noteBinding = (asset) => ({ category: asset.category, candidateIds: [...asset.candidateIds] });
export const noteFitsAsset = (note, asset) => note.category === asset.category
  && note.candidateIds.every((id) => asset.candidateIds.includes(id));

export function assertProductionOperation(state, operationId, request) {
  if (typeof operationId !== 'string' || !operationId.trim() || operationId.length > 200) {
    throw productionError('INVALID_OPERATION_ID', '操作标识无效', 400);
  }
  const key = productionDigest(operationId);
  const fingerprint = productionDigest(request);
  const previous = state?.operations[key];
  if (previous && previous !== fingerprint) throw productionError('PRODUCTION_OPERATION_CONFLICT', '同一操作标识已用于其他修改');
  return { key, fingerprint, repeated: Boolean(previous) };
}
