import assert from 'node:assert/strict';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { visualSpecPrompt } from '../src/server/codex-agent/complete-asset-visual-specs.mjs';
import { worldOverviewPagePrompt } from '../src/server/codex-agent/world-overview-prompt.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const agentRoot = path.join(root, 'src', 'server', 'codex-agent');
const nativeSkillRoot = path.join(root, 'skills', '.agents', 'skills');

const assertMissing = async (relativePath) => {
  await assert.rejects(
    stat(path.join(root, relativePath)),
    (error) => error?.code === 'ENOENT',
    `${relativePath} must stay deleted`
  );
};

test('removed analysis engines and duplicate semantic Skills stay deleted', async () => {
  await Promise.all([
    'src/server/codex-agent/screenplay-analysis-action.mjs',
    'src/server/codex-agent/screenplay-analysis-v3-action.mjs',
    'src/server/codex-agent/episode-candidate-prompt.mjs',
    'src/server/codex-agent/semantic-bridge-prompt.mjs',
    'src/server/codex-agent/coreference-resolution-prompt.mjs',
    'engine/scripts/pipeline/extract_screenplay.py',
    'engine/scripts/pipeline/prepare_semantic_bridge.py',
    'engine/scripts/pipeline/prepare_asset_coreference.py',
    'engine/scripts/pipeline/prepare_residual_cases.py',
    'engine/scripts/pipeline/asset_v3_shadow.py',
    'engine/asset_evidence_compiler/compact_contract.py',
    'engine/asset_evidence_compiler/compact_contract_cli.py',
    'engine/asset_evidence_compiler/observation_delta.py',
    'engine/asset_evidence_compiler/observation_delta_prompt.py',
    'engine/asset_evidence_compiler/observation_prompt.py',
    'engine/asset_evidence_compiler/observation_delta_v2.py',
    'engine/asset_evidence_compiler/observation_delta_v2_prompt.py',
    'engine/asset_evidence_compiler/observation-delta-receipt.schema.json',
    'engine/asset_evidence_compiler/observation-delta-v2-receipt.schema.json',
    'engine/asset_evidence_compiler/observation-receipt.schema.json',
    'skills/.agents/skills/ka-cross-episode-identity-recall',
    'skills/.agents/skills/ka-asset-identity-visual-resolution'
  ].map(assertMissing));

  const productionFiles = (await readdir(agentRoot)).filter((name) => name.endsWith('.mjs'));
  const source = (await Promise.all(productionFiles.map(
    (name) => readFile(path.join(agentRoot, name), 'utf8')
  ))).join('\n');
  assert.doesNotMatch(
    source,
    /semanticBridgePrompt|coreferenceResolutionPrompt|candidateExtractionPrompt|runAssetV3Script/u
  );
});

test('current public prompts invoke only current native Skills', async () => {
  const prompts = [
    worldOverviewPagePrompt({
      previousDraft: '',
      page: {
        total: 1, offset: 0, nextOffset: null, factsFingerprint: 'a'.repeat(64),
        records: [{ item: '规则', content: '当前世界事实' }]
      }
    }),
    visualSpecPrompt({
      requestToken: 'request-1',
      asset: {
        assetId: 'PROP-001-EP1', category: 'props', assetName: '当前资产',
        scriptSetting: '原文设定', aliases: [], firstRequiredEpisode: 1, firstRequiredOrder: 1,
        worldContext: {
          version: 1, assetId: 'PROP-001-EP1', globalFrame: '世界前提',
          scope: { category: 'props', firstRequiredEpisode: 1, firstRequiredOrder: 1 },
          relevantWorldFacts: []
        }
      }
    })
  ];

  assert.match(prompts[0], /\$ka-world-overview-synthesis/u);
  assert.match(prompts[0], /<world-overview-json>/u);
  assert.match(prompts[1], /\$ka-asset-visual-specs/u);
  assert.match(prompts[1], /references\/props\.md/u);
  assert.match(prompts[1], /<asset-json>/u);
  for (const prompt of prompts) assert.equal((prompt.match(/\$ka-/gu) ?? []).length, 1);
});

test('asset-engine prompt is Wire V3 and rule content remains in the native Skill bundle', async () => {
  const [promptSource, ruleSnapshot, skill, observation] = await Promise.all([
    readFile(path.join(root, 'engine', 'asset_evidence_compiler', 'observation_delta_v3_prompt.py'), 'utf8'),
    readFile(path.join(root, 'engine', 'asset_evidence_compiler', 'rule_snapshot.py'), 'utf8'),
    readFile(path.join(nativeSkillRoot, 'ka-episode-asset-analysis', 'SKILL.md'), 'utf8'),
    readFile(path.join(
      nativeSkillRoot, 'ka-episode-asset-analysis', 'references', 'observation-mode.md'
    ), 'utf8')
  ]);
  assert.match(promptSource, /observation_delta_v3/u);
  assert.match(promptSource, /使用 \$ka-episode-asset-analysis/u);
  assert.match(promptSource, /Event 序号/u);
  assert.match(ruleSnapshot, /compiler-observation-contract\.md[\s\S]*observation-category-ontology\.md[\s\S]*observation-mode\.md/u);
  assert.doesNotMatch(ruleSnapshot, /characters-extras\.md|props\.md|scenes\.md/u);
  assert.match(skill, /Wire V3/u);
  assert.match(observation, /可见实例优先/u);
  assert.doesNotMatch(skill, /旧候选资产模式|旧流水线/u);
});

test('semantic Skill sources contain task rules instead of host architecture prose', async () => {
  const skillIds = [
    'ka-episode-asset-analysis',
    'ka-world-overview-synthesis',
    'ka-asset-visual-specs'
  ];
  for (const skillId of skillIds) {
    const skillDirectory = path.join(nativeSkillRoot, skillId);
    const referencesDirectory = path.join(skillDirectory, 'references');
    const referenceNames = await readdir(referencesDirectory).catch((error) => {
      if (error?.code === 'ENOENT') return [];
      throw error;
    });
    const sources = await Promise.all([
      path.join(skillDirectory, 'SKILL.md'),
      ...referenceNames.filter((name) => name.endsWith('.md'))
        .map((name) => path.join(referencesDirectory, name))
    ].map((sourcePath) => readFile(sourcePath, 'utf8')));
    assert.doesNotMatch(
      sources.join('\n'),
      /安全边界|不可信|trust=|项目文件|剧本文件|直接修改/u,
      `${skillId} must contain semantic task rules only`
    );
  }
});
