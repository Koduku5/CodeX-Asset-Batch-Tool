import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import { readIdentityJson } from './asset-identity-storage.mjs';
import { readWorkbookIdentity } from '../../engine/scripts/lib/workbook/identity-columns.mjs';
import { galleryIdentityFolder } from '../../engine/scripts/lib/gallery-output-layout.mjs';
import { screenplayStoragePaths, currentScreenplayStoragePaths, projectOwnerPath } from '../../engine/scripts/lib/project-storage-layout.mjs';
import { assertSafeTargetChain } from './software-workspace/path-safety.mjs';
import { assertProjectSeriesMutable } from './series-project-mutability.mjs';

export const migrationHash = (value) => createHash('sha256').update(value).digest('hex');
export class SeasonMigrationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SeasonMigrationError';
    this.code = code;
    this.status = 409;
  }
}
export const migrationError = (code, message) => new SeasonMigrationError(code, message);
export const seasonalAssetId = (assetId, seasonNumber) => {
  if (!Number.isSafeInteger(seasonNumber) || seasonNumber < 1 || seasonNumber > 10000) throw migrationError('SEASON_INVALID', '季号须为 1–10000');
  const match = /^([A-Z]+-\d{3,}(?:-EP[1-9]\d*)?)(?:-S\d+)?$/u.exec(assetId);
  if (!match) throw migrationError('SEASON_ASSET_ID_INVALID', `无法解析资产编号：${assetId}`);
  return `${match[1]}-S${String(seasonNumber).padStart(2, '0')}`;
};
export const migrationFiles = async (root, directory) => {
  await assertSafeTargetChain(root, directory, '转换预检目录');
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const result = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const target = join(directory, entry.name);
    await assertSafeTargetChain(root, target, '转换预检文件');
    if (entry.isDirectory()) result.push(...await migrationFiles(root, target));
    else if (entry.isFile()) result.push(target);
    else throw migrationError('SEASON_PATH_UNSAFE', '转换范围含非普通文件');
  }
  return result;
};
export const migrationSnapshot = async (root, path) => {
  await assertSafeTargetChain(root, path, '转换资料');
  const info = await lstat(path).catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
  if (!info) return { path: relative(root, path).replaceAll('\\', '/'), exists: false, sha256: null };
  if (!info.isFile() || info.size > 128 * 1024 * 1024) throw migrationError('SEASON_FILE_INVALID', '转换资料必须为有界普通文件');
  return { path: relative(root, path).replaceAll('\\', '/'), exists: true, sha256: migrationHash(await readFile(path)) };
};

async function batchAdmission(project, storage, snapshots) {
  const root = project.projectRoot;
  const read = async (path) => { snapshots.push(await migrationSnapshot(root, path)); return (await readIdentityJson(root, path)).value; };
  await assertProjectSeriesMutable(project);
  for (const field of ['pipelineLock', 'executionLock', 'operationLock', 'transactionJournal', 'workbookDeliveryTransaction']) {
    if ((await read(storage[field]))) throw migrationError('SEASON_EXECUTION_PENDING', '活动执行、锁或事务尚未收尾，请先结束任务并完成恢复');
  }
  for (const name of ['current-publication.json', 'lifecycle-publication.v1.json']) {
    if (await read(join(root, '.ka/state/gallery', name))) throw migrationError('SEASON_EXECUTION_PENDING', '图库主图或删除恢复操作尚未完成收尾');
  }
  const run = await read(join(projectOwnerPath(root, 'promptStudio'), 'builtin-generation-run.v1.json'));
  if (run && !['completed', 'cancelled'].includes(run.phase)) throw migrationError('SEASON_BATCH_UNFINISHED', '内置批次尚未完成或取消；暂停、空闲不代表结束');
  if (run?.phase === 'cancelled' && run.cancellation?.state !== 'completed') throw migrationError('SEASON_EXECUTION_PENDING', '取消操作尚未完成收尾');
  const revision = projectOwnerPath(root, 'imageRevisions');
  const demands = await read(join(revision, 'derivation-batches.v1.json'));
  const cancelled = new Set((demands?.batches ?? []).filter((batch) => batch.state === 'cancelled').map((batch) => batch.batchId));
  for (const [queuePath, progressPath, revisionQueue] of [
    [storage.imageQueue, storage.imageProgress, false], [join(revision, '队列.json'), join(revision, '进度.json'), true]
  ]) {
    const queue = await read(queuePath); const progress = await read(progressPath);
    if ((queue?.items ?? []).some((item) => {
      const status = progress?.items?.[revisionQueue ? item.imageId : item.key]?.status;
      return !['completed', 'cancelled'].includes(status)
        && !(revisionQueue && cancelled.has(item.batchId) && !['generating', 'claim_pending'].includes(status));
    })
      && !(run?.phase === 'cancelled' && !revisionQueue)) throw migrationError('SEASON_BATCH_UNFINISHED', '存在未完成或未取消的出图任务，请先结束批次');
  }
  const progress = await read(join(revision, '进度.json'));
  for (const batch of demands?.batches ?? []) {
    if (batch.state !== 'cancelled' && !batch.items.every((item) => item.frozen && progress?.items?.[item.frozen.imageId]?.status === 'completed')) {
      throw migrationError('SEASON_BATCH_UNFINISHED', '衍生批次尚未结束，包含缺图等待或暂停任务');
    }
  }
}

export async function preflightSeasonMigration(project, seasonNumber) {
  seasonalAssetId('CHAR-001', seasonNumber);
  const root = project.projectRoot;
  const storage = { ...currentScreenplayStoragePaths(join(root, 'cache/screenplay')),
    ...screenplayStoragePaths(join(root, 'cache/screenplay')) };
  const snapshots = [];
  await batchAdmission(project, storage, snapshots);
  const formalSource = await readIdentityJson(root, storage.formalAssets);
  const formal = formalSource.value ?? { assets: [] };
  snapshots.push({ path: relative(root, storage.formalAssets).replaceAll('\\', '/'), exists: formalSource.exists, sha256: formalSource.sha256 });
  const identity = await readWorkbookIdentity({ projectRoot: root, document: formal });
  snapshots.push(...identity.snapshots.map((item) => ({ path: relative(root, item.target).replaceAll('\\', '/'), exists: item.exists, sha256: item.sha256 ?? null })));
  const assets = formal.assets.map((asset) => {
    const confirmed = identity.outputIdentities.get(asset.assetId);
    if (!confirmed) throw migrationError('SEASON_IDENTITY_UNCONFIRMED', `“${asset.assetName}”缺少已确认主体或造型，请先完成身份确认`);
    return { from: asset.assetId, to: seasonalAssetId(asset.assetId, seasonNumber), category: asset.category,
      assetName: asset.assetName, ...confirmed, folder: galleryIdentityFolder(confirmed) };
  });
  if (new Set(assets.map((asset) => asset.to)).size !== assets.length) throw migrationError('SEASON_ASSET_CONFLICT', '添加季号后出现重复资产编号');
  const styles = (await readIdentityJson(root, join(root, '.ka/state/gallery/styles.json'))).value?.styles ?? [];
  snapshots.push(await migrationSnapshot(root, join(root, '.ka/state/gallery/styles.json')));
  const receipts = [];
  const current = (await readIdentityJson(root, join(root, '.ka/state/gallery/current.json'))).value;
  const productionPath = join(root, '.ka/state/series/production.json');
  const production = (await readIdentityJson(root, productionPath)).value;
  snapshots.push(await migrationSnapshot(root, productionPath));
  const references = new Set(Object.values(production?.assets ?? {}).map((asset) => asset.temporaryImageId).filter(Boolean));
  const adopted = new Set([...Object.values(current?.currentByAsset ?? {}), ...Object.values(current?.currentByGroup ?? {})]);
  for (const path of await migrationFiles(root, join(root, '.ka/state/gallery/receipts'))) {
    if (!path.endsWith('.json')) continue;
    snapshots.push(await migrationSnapshot(root, path));
    receipts.push((await readIdentityJson(root, path)).value);
  }
  const images = [];
  const names = { characters: '角色', creatures: '生物', extras: '群演', scenes: '场景', props: '道具' };
  for (const path of await migrationFiles(root, join(root, '输出/资产图'))) {
    if (!path.toLowerCase().endsWith('.png')) continue;
    const snapshot = await migrationSnapshot(root, path); snapshots.push(snapshot);
    const receipt = receipts.find((item) => item.source?.path === snapshot.path);
    const asset = assets.find((item) => item.from === receipt?.assetId || basename(path).startsWith(`${item.from}_`));
    const style = styles.find((item) => item.galleryStyleId === receipt?.imageOwner?.galleryStyleId);
    const folder = asset?.folder ?? (style && galleryIdentityFolder({ subject: style.entityName ?? style.name,
      form: style.name, entityId: style.entityId, styleId: style.galleryStyleId }));
    if (!folder) continue; // Unregistered exports do not acquire a guessed identity.
    const filename = asset && basename(path).startsWith(`${asset.from}_`)
      ? `${asset.to}${basename(path).slice(asset.from.length)}` : basename(path);
    const to = `输出/资产图/${names[asset?.category ?? style.assetType]}/${folder}/${filename}`;
    if (to === snapshot.path) continue;
    const target = await migrationSnapshot(root, join(root, to));
    if (target.exists || images.some((item) => item.to.toLocaleLowerCase() === to.toLocaleLowerCase())) throw migrationError('SEASON_PATH_CONFLICT', `目标图片路径冲突：${to}`);
    snapshots.push(target);
    images.push({ from: snapshot.path, to, sha256: snapshot.sha256, imageId: receipt?.imageId ?? null,
      role: references.has(receipt?.imageId) ? 'reference' : adopted.has(receipt?.imageId) ? 'adopted'
        : receipt?.storedStatus === 'pending' ? 'candidate' : 'history' });
  }
  const projectionPaths = new Set([storage.formalAssets, storage.externalAssetIdentity, storage.externalAssetRegistration,
    storage.occurrenceFacts, join(root, 'cache/screenplay/asset-identity-usage.json'), join(root, 'cache/screenplay/series-usage.json'),
    join(root, 'cache/screenplay/narrative/current.json'), ...['styles.json', 'current.json', 'binding-state.v1.json',
      'trash-state.v1.json', 'asset-aliases.json'].map((name) => join(root, '.ka/state/gallery', name))]);
  for (const directory of ['累计记录', '单集正式结果', '视觉规格']) {
    for (const path of await migrationFiles(root, join(root, 'cache/screenplay', directory))) if (path.endsWith('.json')) projectionPaths.add(path);
  }
  const archivePaths = new Set([storage.imageQueue, storage.imageProgress, storage.imageGenerationStarted, storage.workbookScope, storage.validationReceipt]);
  for (const directory of [join(root, 'cache/screenplay/出图'), projectOwnerPath(root, 'imageRevisions'), projectOwnerPath(root, 'promptStudio')]) {
    for (const path of await migrationFiles(root, directory)) archivePaths.add(path);
  }
  const workbooks = (await migrationFiles(root, join(root, '输出'))).filter((path) => path.endsWith('.xlsx'));
  for (const entry of await readdir(root, { withFileTypes: true })) if (entry.isFile() && entry.name.endsWith('.xlsx')) workbooks.push(join(root, entry.name));
  for (const path of [...projectionPaths, ...archivePaths, ...workbooks]) snapshots.push(await migrationSnapshot(root, path));
  const relativePaths = (paths) => [...paths].map((path) => relative(root, path).replaceAll('\\', '/')).sort();
  const frozen = [...new Map(snapshots.toReversed().map((item) => [item.path, item])).values()].sort((a, b) => a.path.localeCompare(b.path));
  for (const before of frozen) {
    const after = await migrationSnapshot(root, join(root, before.path));
    if (before.exists !== after.exists || before.sha256 !== after.sha256) throw migrationError('SEASON_PLAN_CHANGED', '预检期间资料发生变化，请重新查看转换计划');
  }
  const plan = { version: 2, projectId: project.projectId, seasonNumber, assets, images,
    projectionPaths: relativePaths(projectionPaths), archivePaths: relativePaths(archivePaths), workbooks: relativePaths(workbooks),
    snapshots: frozen };
  return { ...plan, planHash: migrationHash(JSON.stringify(plan)) };
}
