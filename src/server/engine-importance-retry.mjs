import { join } from 'node:path';
import { runAssetEngineScriptDefault } from './codex-agent/pipeline-bridge.mjs';
import { inspectAssetEngineSoftwareSkills, SOFTWARE_SKILLS_REGISTRY_PATH } from './codex-agent/software-skill-integrity.mjs';
import { readNarrativeCatalog, narrativeRoot, narrativeBinding } from './screenplay-pipeline/narrative-project.mjs';
import { engineImportanceRecordUpdates, readAssetImportance } from './asset-importance-service.mjs';
import { projectOwnerPath } from '../../engine/scripts/lib/project-storage-layout.mjs';
import { transactionalCommitJson } from '../../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs';

export async function retryEngineImportance({ project, softwareScriptsRoot, runTurn,
  runEngine = runAssetEngineScriptDefault, skillsRegistryPath = SOFTWARE_SKILLS_REGISTRY_PATH }) {
  const before = await readNarrativeCatalog(project.projectRoot);
  const skills = await inspectAssetEngineSoftwareSkills(skillsRegistryPath);
  const engine = (command, stage = null, itemId = null, payload = null) => runEngine({
    projectRoot: project.projectRoot, softwareScriptsRoot, skillsRoot: skills.skillsRoot,
    command, stage, itemId, payload, assetEngineVersion: 'v3'
  });
  const prepared = await engine('retry-narrative');
  if (prepared.runId !== before?.engineRunId || prepared.sourceFingerprint !== before.sourceFingerprint) {
    throw new Error('当前引擎运行或剧本依据已变化');
  }
  const inputs = await engine('inputs', 'narrative_context');
  for (const item of inputs.items.filter((value) => value.status === 'PENDING')) {
    let receipt;
    try {
      if (item.inputOversized) throw new Error('重要性材料超过输入上限，未截断原文');
      const response = await runTurn({ prompt: item.prompt, outputSchema: item.sdkOutputSchema ?? item.outputSchema });
      receipt = response.output ?? response;
      await engine('commit', 'narrative_context', item.itemId, { inputSha256: item.inputSha256, receipt });
    } catch (error) {
      if (error.outcomeUnknown || !item.fallbackReceipt) throw error;
      receipt = structuredClone(item.fallbackReceipt);
      receipt.assessments.forEach((value) => { value.reason = String(error.message).slice(0, 2000); });
      await engine('commit', 'narrative_context', item.itemId, { inputSha256: item.inputSha256, receipt });
    }
  }
  const result = await engine('narrative-results');
  const current = await readNarrativeCatalog(project.projectRoot);
  if (current.inputHash !== before.inputHash || current.engineRunId !== before.engineRunId) throw new Error('重要性已被其他操作修改，请刷新');
  const summaries = new Map(result.catalog.publishedAssets.map((asset) => [asset.assetId,
    result.catalog.assets[narrativeBinding(asset.candidateIds)].importance]));
  const updates = await engineImportanceRecordUpdates(project.projectRoot, summaries);
  const owner = projectOwnerPath(project.projectRoot, 'screenplay');
  updates.set(join(narrativeRoot(project.projectRoot), 'current.json'), result.catalog);
  await transactionalCommitJson(owner, 'engine-importance-retry', updates);
  return readAssetImportance(project.projectRoot);
}
