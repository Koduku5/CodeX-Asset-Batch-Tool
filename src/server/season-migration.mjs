import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { runProjectPipelineScript } from './codex-agent/pipeline-bridge.mjs';
import { lstatOrNull } from './software-workspace/path-safety.mjs';

export async function migrateSeasonProject({ projectRoot, settings, softwareScriptsRoot }) {
  const root = join(projectRoot, 'cache', 'screenplay');
  const records = await readdir(join(root, '累计记录')).catch((error) => {
    if (error.code === 'ENOENT') return []; throw error;
  });
  if (!records.length && !await lstatOrNull(join(root, '正式资产.json'))) return { assetCount: 0 };
  const result = JSON.parse(await runProjectPipelineScript({ projectRoot, softwareScriptsRoot,
    runtime: 'python', script: 'season_migration.py', argumentsList: [], input: JSON.stringify(settings),
    label: '已有项目季号迁移', errorCode: 'SEASON_MIGRATION_FAILED' }));
  if (!result.ok) throw new Error('季号迁移未完成');
  return result;
}
