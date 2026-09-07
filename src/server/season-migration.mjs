import { copyFile, mkdir, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { runProjectPipelineScript } from './codex-agent/pipeline-bridge.mjs';
import { writeJsonFileAtomic } from './storage/atomic-json-file.mjs';
import { assertSafeTargetChain } from './software-workspace/path-safety.mjs';
import { readIdentityJson } from './asset-identity-storage.mjs';
import { migrationHash, migrationSnapshot, migrationError, preflightSeasonMigration } from './season-migration-preflight.mjs';
import { migrationProjector, migrationUsage } from './season-migration-projections.mjs';
import { FINAL_EXTERNAL_ASSET_WORKBOOK_LAYOUT } from '../../engine/scripts/lib/workbook/external-asset-workbook-layout.mjs';

const journalPath = (root) => join(root, '.ka/state/series/migration.json');
const conflict = () => { throw migrationError('SEASON_PLAN_CHANGED', '转换资料已变化，请重新预检；已开始的转换请先恢复'); };
const bytes = (value) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
const write = async (path, value) => { await mkdir(dirname(path), { recursive: true }); await writeJsonFileAtomic(path, value); };
const json = async (root, path) => (await readIdentityJson(root, join(root, path))).value;
const retired = (path) => path.endsWith('/提示词分支匹配.json') || !path.includes('/配置/') && !path.endsWith('/pool-config.json');

export async function prepareSeasonMigration(project, seasonNumber, expectedPlanHash) {
  const pending = (await readIdentityJson(project.projectRoot, journalPath(project.projectRoot))).value;
  if (pending) {
    if (pending.version !== 2 || pending.plan.projectId !== project.projectId || pending.plan.seasonNumber !== seasonNumber) conflict();
    if (expectedPlanHash && pending.plan.planHash !== expectedPlanHash) conflict();
    return pending.plan;
  }
  const plan = await preflightSeasonMigration(project, seasonNumber);
  if (expectedPlanHash && plan.planHash !== expectedPlanHash) conflict();
  return plan;
}

export async function migrateSeasonProject({ projectRoot, projectId, settings, softwareScriptsRoot, migrationPlan,
  ownsExecutionLease = false, checkpoint = async () => {} }) {
  const root = projectRoot;
  const path = journalPath(root);
  let journal = (await readIdentityJson(root, path)).value;
  if (journal && (journal.version !== 2 || JSON.stringify(journal.settings) !== JSON.stringify(settings)
    || journal.plan.projectId !== projectId)) conflict();
  if (journal?.complete) return { ok: true, assetCount: journal.plan.assets.length, resumed: true };
  if (!journal) {
    const plan = migrationPlan ?? await preflightSeasonMigration({ projectRoot, projectId }, settings.seasonNumber);
    const { planHash, ...content } = plan;
    if (plan.projectId !== projectId || plan.seasonNumber !== settings.seasonNumber || migrationHash(JSON.stringify(content)) !== planHash) conflict();
    for (const before of plan.snapshots) {
      // The coordinator acquired this lease after the read-only preview. All
      // other locks and files must still match the frozen plan.
      if (ownsExecutionLease && /(?:\/execution\.json|\/\.pipeline\.execution\.lock)$/u.test(before.path)) continue;
      const after = await migrationSnapshot(root, join(root, before.path));
      if (before.exists !== after.exists || before.sha256 !== after.sha256) conflict();
    }
    const receipts = await Promise.all(plan.snapshots.filter((item) => item.path.includes('/gallery/receipts/') && item.exists)
      .map((item) => json(root, item.path)));
    const project = migrationProjector(plan, settings, receipts);
    const formalPath = 'cache/screenplay/正式资产.json';
    const formal = project(formalPath, await json(root, formalPath) ?? { version: 2, kind: 'formal-assets-current', assets: [] });
    const changes = [];
    const add = (target, value) => {
      const before = plan.snapshots.find((item) => item.path === target)?.sha256 ?? null;
      changes.push({ path: target, before, after: migrationHash(bytes(value)), value });
    };
    for (const target of plan.projectionPaths) {
      if (target.endsWith('/asset-aliases.json') || target.endsWith('/series-usage.json')) continue;
      const source = await json(root, target);
      if (source === null) continue;
      const value = project(target, source, formal);
      if (JSON.stringify(source) !== JSON.stringify(value)) add(target, value);
    }
    const existingAliases = await json(root, '.ka/state/gallery/asset-aliases.json') ?? { version: 1, assets: {}, paths: {} };
    const ids = Object.fromEntries(plan.assets.filter((asset) => asset.from !== asset.to).map((asset) => [asset.from, asset.to]));
    const paths = Object.fromEntries(plan.images.map((image) => [image.from, image.to]));
    add('.ka/state/gallery/asset-aliases.json', { version: 1,
      assets: { ...Object.fromEntries(Object.entries(existingAliases.assets).map(([key, value]) => [key, ids[value] ?? value])), ...ids },
      paths: { ...Object.fromEntries(Object.entries(existingAliases.paths).map(([key, value]) => [key, paths[value] ?? value])), ...paths } });
    add('cache/screenplay/series-usage.json', migrationUsage(plan, settings, formal,
      await json(root, 'cache/screenplay/asset-identity-usage.json'), await json(root, 'cache/screenplay/导入身份.json')));
    journal = { version: 2, settings, plan, formal, changes, complete: false, phase: 'prepared' };
    await assertSafeTargetChain(root, path, '转换恢复记录');
    await write(path, journal);
    await checkpoint('prepared');
  }
  const archiveRoot = `.ka/state/series/migration-archive/${journal.plan.planHash}`;
  const snapshotByPath = new Map(journal.plan.snapshots.map((item) => [item.path, item]));
  for (const source of journal.plan.archivePaths) {
    const before = snapshotByPath.get(source); if (!before?.exists) continue;
    const target = join(root, archiveRoot, source);
    const archived = await migrationSnapshot(root, target);
    if (archived.exists) { if (archived.sha256 !== before.sha256) conflict(); }
    else {
      if ((await migrationSnapshot(root, join(root, source))).sha256 !== before.sha256) conflict();
      await mkdir(dirname(target), { recursive: true });
      const staged = `${target}.migration-part`;
      await assertSafeTargetChain(root, staged, '转换归档暂存');
      await copyFile(join(root, source), staged);
      if ((await migrationSnapshot(root, staged)).sha256 !== before.sha256) conflict();
      await checkpoint('archive-staged');
      await rename(staged, target);
    }
  }
  await checkpoint('archived');
  for (const move of journal.plan.images) {
    const source = join(root, move.from); const target = join(root, move.to);
    const from = await migrationSnapshot(root, source); const to = await migrationSnapshot(root, target);
    if (to.exists) { if (from.exists || to.sha256 !== move.sha256) conflict(); }
    else {
      if (from.sha256 !== move.sha256) conflict();
      await mkdir(dirname(target), { recursive: true }); await rename(source, target);
    }
  }
  await checkpoint('images');
  for (const change of journal.changes) {
    const target = join(root, change.path); const current = await migrationSnapshot(root, target);
    if (current.sha256 === change.after) continue;
    if (current.sha256 !== change.before) conflict();
    await write(target, change.value);
  }
  await checkpoint('projections');
  if (journal.plan.assets.length || journal.plan.workbooks.length) await runProjectPipelineScript({ projectRoot, softwareScriptsRoot,
    runtime: 'python', script: 'season_migration.py', argumentsList: [], input: JSON.stringify({ plan: journal.plan, formal: journal.formal,
      workbookLayouts: FINAL_EXTERNAL_ASSET_WORKBOOK_LAYOUT }),
    label: '生成季号交付表', errorCode: 'SEASON_WORKBOOK_FAILED' });
  await checkpoint('workbooks');
  for (const source of journal.plan.archivePaths.filter(retired)) {
    const current = await migrationSnapshot(root, join(root, source));
    if (!current.exists) continue;
    if (current.sha256 !== snapshotByPath.get(source)?.sha256) conflict();
    await unlink(join(root, source));
  }
  journal.phase = 'completed'; journal.complete = true;
  await writeJsonFileAtomic(path, journal);
  await checkpoint('completed');
  return { ok: true, assetCount: journal.plan.assets.length, resumed: false };
}
