import { lstat, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { screenplayStoragePaths } from '../../engine/scripts/lib/project-storage-layout.mjs';
import { withRecoveredPipelineTransactionSnapshot, transactionalCommitJson } from '../../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs';
import { resolveProjectScreenplayRoot } from './project-storage/layout.mjs';
import { assertSafePath } from './gallery/path-safety.mjs';
import { identityError, validateIdentityLedger, identityView, reviseIdentity } from './asset-identity-ledger.mjs';

export const readIdentityJson = async (projectRoot, target) => {
  await assertSafePath(projectRoot, target, { type: 'file', mayBeMissing: true });
  let info;
  try { info = await lstat(target); } catch (error) {
    if (error.code === 'ENOENT') return { value: null, exists: false, sha256: null };
    throw error;
  }
  if (info.size > 128 * 1024 * 1024) throw identityError('ASSET_IDENTITY_INVALID', '身份相关文件过大');
  const raw = await readFile(target);
  try { return { value: JSON.parse(raw), exists: true, sha256: createHash('sha256').update(raw).digest('hex') }; }
  catch { throw identityError('ASSET_IDENTITY_INVALID', '身份相关文件无法读取'); }
};

export const readImportedIdentitySnapshot = async ({
  projectRoot, projectId, cacheRoot, storage = screenplayStoragePaths(cacheRoot), afterRead = async () => {}
}) => {
  const identity = await readIdentityJson(projectRoot, storage.externalAssetIdentity);
  await afterRead('external-identity');
  if (!identity.exists) return null;
  const formal = await readIdentityJson(projectRoot, storage.formalAssets);
  await afterRead('formal-assets');
  const registration = await readIdentityJson(projectRoot, storage.externalAssetRegistration);
  await afterRead('external-registration');
  validateIdentityLedger(identity.value, { projectId, formal: formal.value, registration: registration.value });
  return { ...identity, formalAssets: formal.value.assets, cacheRoot, target: storage.externalAssetIdentity };
};

export const readImportedIdentity = async ({ projectRoot, projectId }) => {
  const cacheRoot = await resolveProjectScreenplayRoot(projectRoot);
  try { await lstat(cacheRoot); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  return withRecoveredPipelineTransactionSnapshot(cacheRoot, () => readImportedIdentitySnapshot({
    projectRoot, projectId, cacheRoot
  }));
};

export const createAssetIdentityOperations = ({ resolveRoot }) => {
  const getIdentity = async ({ projectId }) => identityView((await readImportedIdentity({ projectId,
    projectRoot: await resolveRoot(projectId) }))?.value);
  const setDefaultStyle = async ({ projectId, entityId, galleryStyleId, expectedRevision }) => {
    const projectRoot = await resolveRoot(projectId);
    const snapshot = await readImportedIdentity({ projectId, projectRoot });
    if (!snapshot || typeof expectedRevision !== 'string' || snapshot.value.revision !== expectedRevision) {
      throw identityError('ASSET_IDENTITY_CONFLICT', '主体资料已变化，请刷新后重新选择基础形态');
    }
    const document = snapshot.value;
    const entity = document.entities.find((item) => item.entityId === entityId);
    if (!entity || !document.rows.some((row) => row.entityId === entityId && row.galleryStyleId === galleryStyleId && row.status === 'confirmed')) {
      throw identityError('ASSET_IDENTITY_INVALID_SELECTION', '只能选择该主体已确认的造型作为基础形态', 422);
    }
    entity.defaultStyleId = galleryStyleId;
    entity.defaultSource = 'manual';
    entity.defaultReason = '人工修正基础形态';
    const updated = reviseIdentity(document);
    try {
      await transactionalCommitJson(snapshot.cacheRoot, 'asset_identity_default', new Map(), { operations: [{
        action: 'write-json', target: snapshot.target, value: updated, expectedBeforeExists: true,
        expectedBeforeSha256: snapshot.sha256
      }] });
    } catch (error) {
      if (error.code === 'PIPELINE_TRANSACTION_PROTOCOL') throw identityError('ASSET_IDENTITY_CONFLICT', '主体资料已变化，请刷新后重新选择基础形态');
      throw error;
    }
    return identityView(updated);
  };
  return { getIdentity, setDefaultStyle };
};
