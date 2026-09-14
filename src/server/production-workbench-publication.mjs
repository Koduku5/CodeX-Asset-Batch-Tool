import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, copyFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { constants } from 'node:fs';
import { createCurrentFormalAssetsDocument, readCurrentFormalAssetsFile } from '../../engine/scripts/lib/formal-assets-contract.mjs';
import { currentScreenplayStoragePaths, projectOwnerPath } from '../../engine/scripts/lib/project-storage-layout.mjs';
import { transactionalCommitJson, recoverPendingTransaction } from '../../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs';
import { assertSafeOutputPath, readStableFileSnapshot } from '../../engine/scripts/lib/pipeline_runtime.mjs';
import { renderReviewedWorkbook } from '../../engine/scripts/lib/workbook/current-formal-workbook.mjs';
import { readWorkbookIdentity } from '../../engine/scripts/lib/workbook/identity-columns.mjs';
import { roleIdentitySummary } from '../../engine/scripts/lib/person-fact-display.mjs';
import { createWorkbookScopeReceipt } from '../../engine/scripts/lib/workbook/scope-receipt.mjs';
import { sealIdentityReviewUnderOwner } from './screenplay-pipeline/identity-review-service.mjs';
import { inspectScreenplayPipelineState } from './screenplay-pipeline/state-store.mjs';
import { preflightSeriesSeal, publishSeriesSeal, withSeriesSeal } from './screenplay-pipeline/series-run.mjs';
import { productionDigest, productionError, productionRoot } from './production-workbench-storage.mjs';
import { withCurrentProductionCommit, withWorldOverviewPublication } from './screenplay-pipeline/merge-lock-execution.mjs';
import { SeriesAssetLibrary, normalizeSeriesSettings, withSeriesPublication } from './series-assets.mjs';
import { readReviewedSeriesProductionUsage, validateReviewedSeriesProduction } from './series-production-reviewed-usage.mjs';
import { writeJsonFileAtomic } from './storage/atomic-json-file.mjs';

const bytes = (value) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
const sha = (value) => createHash('sha256').update(value).digest('hex');
export const activeProductionPublications = new Set();
const publicationIsRunning = (lock) => {
  if (lock?.state !== 'publishing' || !Number.isInteger(lock.ownerPid)) return false;
  if (lock.ownerPid === process.pid) return activeProductionPublications.has(lock.operationId);
  try { process.kill(lock.ownerPid, 0); return true; } catch { return false; }
};
export const productionContentFingerprint = (data) => productionDigest([
  data.production.world.genre, data.production.world.text,
  [...data.assets].sort((a, b) => a.key.localeCompare(b.key)).map((asset) => [asset.key, asset.assetName, asset.category,
    asset.candidateIds, asset.identity, asset.visualDescription ?? asset.scriptSetting,
    roleIdentitySummary(asset.identityFacts) || asset.roleIdentity || '', asset.productionNotes])
]);

export function projectProductionLock(data, state, { running, needsRecovery, unresolved }) {
  const saved = state?.lock;
  const unchanged = saved?.contentFingerprint === productionContentFingerprint(data);
  const pending = saved && ['publishing', 'failed'].includes(saved.state);
  const lockState = pending ? publicationIsRunning(saved) ? 'publishing' : 'failed' : saved?.state;
  const missing = data.assets.some((asset) => data.production.assetsByKey[asset.key]?.state !== 'ready');
  const reason = pending ? '原资产表发布尚未完成，请重试该操作。' : running || needsRecovery ? '请先完成制作内容生成及任务核对。'
    : data.sourceKind !== 'external' && !data.analysisReady ? '全部逐集分析与主角识别完成后才能锁定。'
    : unresolved ? '请先处理剩余的身份与造型疑点。' : !data.assets.length ? '当前没有需要锁定的资产。'
      : missing ? '请先补齐并核对所有制作说明。'
        : data.sourceKind !== 'external' && data.production.world.state !== 'ready' ? '请先补齐世界观。'
          : saved?.state === 'published' && unchanged ? '当前内容已锁定并导出，可继续查看和修改。' : null;
  return { state: pending ? lockState : saved?.state === 'published' && unchanged ? 'published' : 'idle',
    canLock: pending ? lockState === 'failed' : !reason, blockedReason: reason,
    error: pending ? saved.error ?? (lockState === 'failed' ? '发布服务已中断，请重试原操作。' : null) : null, operationId: saved?.operationId ?? null,
    retryExpectedRevision: pending ? saved.snapshot.production.revision : null,
    result: saved?.state === 'published' ? saved.result : null };
}

export async function synchronizeReviewedPublication({ workspace, project, snapshot }) {
  if (snapshot.sourceKind === 'external' || !normalizeSeriesSettings(project.seriesAssets).enabled) return;
  const storage = currentScreenplayStoragePaths(projectOwnerPath(project.projectRoot, 'screenplay'));
  const formal = await readCurrentFormalAssetsFile(storage.formalAssets, { optional: false });
  const { document } = await inspectScreenplayPipelineState(project.projectRoot, project.projectId);
  // Publish to other seasons only after the complete reviewed formal/Excel
  // commit exists. Newly visible visuals already include their final prose.
  await publishSeriesSeal({ workspace, project, document, productionAssets: formal.document.assets });
  const usage = await readReviewedSeriesProductionUsage(project);
  if (!usage) return;
  usage.assets = usage.assets.map((asset) => {
    const current = formal.document.assets.find((row) => row.assetId === asset.assetId && row.category === asset.category);
    if (!current) throw productionError('PRODUCTION_PUBLICATION_BINDING_INVALID', '系列资料与本次正式清单不一致');
    return { ...asset, assetName: current.assetName, scriptSetting: current.scriptSetting, productionNotes: current.productionNotes };
  });
  const library = new SeriesAssetLibrary(workspace.workspaceRoot);
  await withSeriesPublication(workspace.workspaceRoot, project.seriesAssets.seriesId, async () => {
    const current = await library.read(project.seriesAssets.seriesId);
    const before = JSON.stringify(current);
    validateReviewedSeriesProduction(current, project, usage);
    if (JSON.stringify(current) !== before) {
      current.revision++;
      await writeJsonFileAtomic(join(await library.path(current.seriesId), 'library.json'), current);
    }
  });
}

// Caller holds the identity-review owner throughout the intent and commit. The
// existing journal is rooted at the project for this cross-folder publication;
// its path checks still forbid links and paths outside that exact project.
export async function publishReviewedProduction({ project, workspace, snapshot, operationId,
  renderWorkbook = renderReviewedWorkbook, maybeFault = async () => {}, transactionOptions = {} }) {
  const root = project.projectRoot;
  const storage = currentScreenplayStoragePaths(projectOwnerPath(root, 'screenplay'));
  await recoverPendingTransaction(root);
  const working = join(productionRoot(root), 'publications', productionDigest(operationId));
  await assertSafeOutputPath(root, working);
  await mkdir(working, { recursive: true });
  const receiptPath = join(working, 'receipt.json');
  let receipt;
  try { receipt = JSON.parse(await readFile(receiptPath, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (receipt) {
    if (receipt.workbookPath !== join(root, '输出', '剧本资产制表.xlsx')) throw new Error('资产表发布回执路径无效');
    const [formal, workbook, world, scope] = await Promise.all([
      storage.formalAssets, receipt.workbookPath, storage.worldOverview, storage.workbookScope
    ].map(readStableFileSnapshot));
    if (formal.sha256 !== receipt.formalAssetsSha256 || workbook.sha256 !== receipt.workbookSha256
      || world.sha256 !== receipt.worldOverviewSha256 || scope.sha256 !== receipt.scopeSha256) {
      throw productionError('PRODUCTION_PUBLICATION_SUPERSEDED', '该发布已经完成，但文件又发生变化，请核对后重新发布');
    }
    return { workbookPath: receipt.workbookPath, assetCount: receipt.assetCount,
      formalAssetsSha256: receipt.formalAssetsSha256, workbookSha256: receipt.workbookSha256 };
  }
  let sealed = null;
  if (snapshot.sourceKind !== 'external') {
    const pipeline = await inspectScreenplayPipelineState(root, project.projectId);
    if (!pipeline || pipeline.document.sourceFingerprint !== snapshot.sourceFingerprint) {
      throw productionError('PRODUCTION_PUBLICATION_SOURCE_CHANGED', '原文已经变化，无法发布旧核对结果');
    }
    sealed = await withSeriesSeal(workspace, project, async () => {
      await preflightSeriesSeal(workspace, project, snapshot.review.sourceRevision);
      const result = await sealIdentityReviewUnderOwner({ project, projectRoot: root,
        document: pipeline.document, sourceRevision: snapshot.review.sourceRevision, operationId });
      return result;
    });
  }
  await maybeFault('after_identity_sealed');
  const approved = sealed?.assets ?? snapshot.assets;
  const assets = approved.map((record, index) => {
    const asset = snapshot.assets.find((item) => item.key === record.draftAssetId || item.assetId === record.assetId);
    if (!asset) throw productionError('PRODUCTION_PUBLICATION_BINDING_INVALID', '核对内容与正式编号无法对应');
    return { assetId: record.assetId, category: asset.category, assetName: asset.assetName,
      scriptSetting: asset.visualDescription ?? asset.scriptSetting, productionNotes: asset.productionNotes,
      roleIdentity: snapshot.sourceKind === 'external' ? asset.roleIdentity ?? '' : roleIdentitySummary(asset.identityFacts),
      appearanceCount: record.appearanceCount ?? (asset.occurrences.length ? new Set(asset.occurrences.map((f) => f.episodeIndex)).size : null),
      sourceOrder: index + 1, importance: asset.importance };
  });
  const document = createCurrentFormalAssetsDocument(assets);
  const world = { genre: snapshot.production.world.genre, content: snapshot.production.world.text };
  const identity = snapshot.sourceKind === 'external' ? await readWorkbookIdentity({ projectRoot: root, document }) : {
    cells: new Map(approved.map((record) => {
      const asset = snapshot.assets.find((item) => item.key === record.draftAssetId || item.assetId === record.assetId);
      const label = asset.assetName.startsWith(`${asset.entityName}【`) && asset.assetName.endsWith('】')
        ? asset.assetName.slice(asset.entityName.length + 1, -1) : asset.assetName;
      return [record.assetId, [asset.entityName, label, typeof asset.identity?.isDefault === 'boolean'
        ? asset.identity.isDefault ? '是' : '否' : '', asset.entityId, '人工核对的实体与造型归属']];
    })), snapshots: [], outputIdentities: new Map()
  };
  const stagedWorkbook = join(working, 'reviewed.xlsx');
  await renderWorkbook({ document, world, identity, target: stagedWorkbook });
  await maybeFault('after_workbook_rendered');
  const workbookBytes = await readFile(stagedWorkbook);
  if (workbookBytes.length < 4 || workbookBytes[0] !== 0x50 || workbookBytes[1] !== 0x4b) {
    throw productionError('PRODUCTION_WORKBOOK_INVALID', '资产表导出没有产生有效的 XLSX 文件');
  }
  const workbookPath = join(root, '输出', '剧本资产制表.xlsx');
  const formalBytes = bytes(document), worldBytes = bytes(world);
  const result = { workbookPath, assetCount: document.assets.length,
    formalAssetsSha256: sha(formalBytes), workbookSha256: sha(workbookBytes) };
  const scope = createWorkbookScopeReceipt({ sourceFingerprint: result.formalAssetsSha256,
    validationFingerprint: sha(worldBytes), workbookSha256: result.workbookSha256 });
  const publicationReceipt = { ...result, worldOverviewSha256: sha(worldBytes), scopeSha256: sha(bytes(scope)) };
  const targets = [storage.formalAssets, storage.worldOverview, workbookPath, storage.workbookScope, receiptPath];
  for (const target of targets) await assertSafeOutputPath(root, target);
  return withCurrentProductionCommit(root, async () => {
  const before = await Promise.all(targets.map(readStableFileSnapshot));
  if ((before[0].sha256 ?? null) !== snapshot.formalRevision) {
    throw productionError('PRODUCTION_PUBLICATION_CONFLICT', '正式资料已经被另一项操作修改，已停止发布');
  }
  if (before[2].exists) {
    const backup = join(root, '备份', `剧本资产制表_${randomUUID()}.xlsx`);
    await assertSafeOutputPath(root, backup); await mkdir(dirname(backup), { recursive: true });
    await copyFile(workbookPath, backup, constants.COPYFILE_EXCL);
    if ((await readStableFileSnapshot(backup)).sha256 !== before[2].sha256) throw new Error('旧资产表备份校验失败');
  }
  await maybeFault('before_publication_commit');
  await withWorldOverviewPublication(storage.worldOverviewLock, () => transactionalCommitJson(root,
    'reviewed_production_publication', new Map(), { ...transactionOptions, operations:
      [formalBytes, worldBytes, workbookBytes, bytes(scope), bytes(publicationReceipt)].map((value, index) => ({
        action: 'write-bytes', target: targets[index], value,
        expectedBeforeExists: before[index].exists, expectedBeforeSha256: before[index].sha256 ?? null
      })) }));
  await maybeFault('after_publication_commit');
  return result;
  });
}
