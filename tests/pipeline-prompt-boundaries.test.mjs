import assert from 'node:assert/strict';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { visualSpecPrompt } from '../src/server/codex-agent/complete-asset-visual-specs.mjs';
import { coreferenceResolutionPrompt } from '../src/server/codex-agent/coreference-resolution-prompt.mjs';
import { candidateResultSchema } from '../src/server/codex-agent/contracts.mjs';
import { candidateExtractionPrompt } from '../src/server/codex-agent/episode-candidate-prompt.mjs';
import { semanticBridgePrompt } from '../src/server/codex-agent/semantic-bridge-prompt.mjs';
import { worldOverviewPagePrompt } from '../src/server/codex-agent/world-overview-prompt.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const agentRoot = path.join(root, 'src', 'server', 'codex-agent');
const nativeSkillRoot = path.join(root, 'skills', '.agents', 'skills');

const promptSources = [
  'episode-candidate-prompt.mjs',
  'semantic-bridge-prompt.mjs',
  'coreference-resolution-prompt.mjs',
  'world-overview-prompt.mjs',
  'complete-asset-visual-specs.mjs'
];

const expectedCallIntents = Object.freeze([
  ['ka-episode-asset-analysis', '使用 $ka-episode-asset-analysis 分析下面这一个单集 JSON，并按本次调用提供的 output schema 返回结果。'],
  ['ka-cross-episode-identity-recall', '使用 $ka-cross-episode-identity-recall 分析下面这一个跨集身份线索 JSON，并按本次调用提供的 output schema 返回结果。'],
  ['ka-asset-identity-visual-resolution', '使用 $ka-asset-identity-visual-resolution 解析下面这一个资产身份与视觉形态判定 JSON，并按本次调用提供的 output schema 返回结果。'],
  ['ka-world-overview-synthesis', '使用 $ka-world-overview-synthesis 处理下面这一个世界观总览任务 JSON，并按本次调用提供的 output schema 返回结果。'],
  ['ka-asset-visual-specs', '使用 $ka-asset-visual-specs 为下面这一个正式资产 JSON 生成视觉规格，并按本次调用提供的 output schema 返回结果。']
]);

const assertMissing = async (relativePath) => {
  await assert.rejects(
    stat(path.join(root, relativePath)),
    (error) => error?.code === 'ENOENT',
    `${relativePath} must stay deleted`
  );
};

test('legacy mixed prompts and the broad pipeline Skill stay deleted', async () => {
  await Promise.all([
    'src/server/codex-agent/analyze-screenplay.mjs',
    'src/server/codex-agent/common-prompt.mjs',
    'src/server/codex-agent/legacy-screenplay-analysis-action.mjs',
    'src/server/codex-agent/legacy-screenplay-analysis-prompt.mjs',
    'skills/.agents/skills/ka-script-pipeline/SKILL.md',
    'artifacts/split-to-fill-current',
    'artifacts/split-to-fill-current.zip'
  ].map(assertMissing));

  const productionFiles = (await readdir(agentRoot)).filter((name) => name.endsWith('.mjs'));
  const source = (await Promise.all(productionFiles.map(
    (name) => readFile(path.join(agentRoot, name), 'utf8')
  ))).join('\n');
  assert.doesNotMatch(
    source,
    /COMMON_PROMPT|skillRoutedPrompt|candidateExtractionRetryPrompt|ka-script-pipeline/u
  );
});

test('pipeline prompt serializers contain native Skill intent, mandatory reads, and current JSON', async () => {
  const prompts = [
    candidateExtractionPrompt({
      rawEpisode: {
        source: 'screenplay.txt', episode: 1,
        blocks: [{ blockId: 'EP0001-B00001', text: '当前单集原文' }]
      }
    }),
    semanticBridgePrompt({
      bridgeId: 'BRIDGE-0000000000000001', bucket: 'subjects',
      components: [], identityFacts: [], maxGroupComponents: 12
    }),
    coreferenceResolutionPrompt({
      schemaVersion: 5, caseId: 'CASE-0000000000000001', category: 'characters', candidates: []
    }),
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

  assert.deepEqual(
    prompts.slice(0, 3).map((prompt) => prompt.split('\n', 1)[0]),
    expectedCallIntents.slice(0, 3).map(([, intent]) => intent)
  );
  assert.match(prompts[3], /^在生成任何回执前，必须先从头到尾完整读取并严格遵守 \$ka-world-overview-synthesis。/u);
  assert.match(prompts[4], /^在生成任何回执前，必须先从头到尾完整读取并严格遵守 \$ka-asset-visual-specs 及当前资产类别 reference。/u);
  assert.match(
    prompts[3],
    /Get-Content -LiteralPath '\.agents\/skills\/ka-world-overview-synthesis\/SKILL\.md' -Raw/u
  );
  assert.match(
    prompts[4],
    /Get-Content -LiteralPath '\.agents\/skills\/ka-asset-visual-specs\/SKILL\.md' -Raw; Get-Content -LiteralPath '\.agents\/skills\/ka-asset-visual-specs\/references\/props\.md' -Raw/u
  );

  for (const prompt of prompts) {
    assert.match(
      prompt,
      /<[^>]+>\n\{.*\}\n<\/[^>]+>$/su
    );
    assert.equal((prompt.match(/\$ka-/gu) ?? []).length, 1);
    assert.doesNotMatch(
      prompt,
      /不可信|安全边界|trust=|untrusted-|固定 worker|流水线|禁止调用|不得读取/u
    );
  }

  const sources = await Promise.all(promptSources.map(
    (name) => readFile(path.join(agentRoot, name), 'utf8')
  ));
  assert.equal((sources.join('\n').match(/\$ka-/gu) ?? []).length, promptSources.length);

  for (const [skillId, intent] of expectedCallIntents) {
    const metadata = await readFile(
      path.join(nativeSkillRoot, skillId, 'agents', 'openai.yaml'),
      'utf8'
    );
    assert.equal(metadata.includes(`default_prompt: "${intent}"`), true);
  }
});

test('coreference retry prompt carries bounded validator feedback before the unchanged case JSON', () => {
  const casePackage = {
    schemaVersion: 5,
    caseId: 'CASE-0000000000000001',
    category: 'characters',
    candidates: []
  };
  const prompt = coreferenceResolutionPrompt(
    casePackage,
    new Error('Codex Agent 完成回执 $.entities[0].visualForms[0].supportingEvidenceIds 条目数小于限制')
  );
  assert.match(prompt, /上一次 JSON 未通过本次 output schema 或语义规则校验/u);
  assert.match(prompt, /supportingEvidenceIds 条目数小于限制/u);
  assert.equal((prompt.match(/\$ka-/gu) ?? []).length, 1);
  assert.match(prompt, /<coreference-case-json>\n\{.*\}\n<\/coreference-case-json>$/su);
});

test('semantic bridge retry prompt carries bounded validator feedback', () => {
  const bridgePackage = {
    bridgeId: 'BRIDGE-0000000000000001', bucket: 'subjects',
    components: [], identityFacts: [], maxGroupComponents: 12
  };
  const prompt = semanticBridgePrompt(
    bridgePackage,
    new Error('同一语义补漏组件不得重复分组')
  );
  assert.match(prompt, /上一次 JSON 未通过本次 output schema 或语义规则校验/u);
  assert.match(prompt, /同一语义补漏组件不得重复分组/u);
  assert.equal((prompt.match(/\$ka-/gu) ?? []).length, 1);
  assert.match(prompt, /<semantic-bridge-json>\n\{.*\}\n<\/semantic-bridge-json>$/su);
});

test('semantic Skill sources contain task rules instead of pipeline architecture prose', async () => {
  const skillIds = [
    'ka-episode-asset-analysis',
    'ka-cross-episode-identity-recall',
    'ka-asset-identity-visual-resolution',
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
      /安全边界|不可信|trust=|固定脚本|流水线文件|项目文件|剧本文件|直接修改/u,
      `${skillId} must contain semantic task rules only`
    );
  }
});

test('SDK output schemas stay structural and do not become a second prompt', () => {
  const schema = candidateResultSchema({
    episode: 1,
    source: 'screenplay.txt',
    blockIds: ['EP0001-B00001']
  });
  const visit = (value) => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!value || typeof value !== 'object') return;
    assert.equal(Object.hasOwn(value, 'description'), false);
    Object.values(value).forEach(visit);
  };
  visit(schema);
});
