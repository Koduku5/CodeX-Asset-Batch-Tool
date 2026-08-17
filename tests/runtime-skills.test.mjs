import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { visualSpecPrompt } from '../src/server/codex-agent/complete-asset-visual-specs.mjs';
import { coreferenceResolutionPrompt } from '../src/server/codex-agent/coreference-resolution-prompt.mjs';
import { candidateExtractionPrompt } from '../src/server/codex-agent/episode-candidate-prompt.mjs';
import { semanticBridgePrompt } from '../src/server/codex-agent/semantic-bridge-prompt.mjs';
import {
  worldOverviewPagePrompt,
  worldOverviewQualityRetryPrompt
} from '../src/server/codex-agent/world-overview-prompt.mjs';
import {
  DEFAULT_SOFTWARE_SKILLS_ROOT,
  SOFTWARE_SKILL_IDS,
  resolveNativeSoftwareSkillsRoot,
  resolveSoftwareSkillPath
} from '../src/server/software-skill-layout.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skillRoot = path.join(root, 'skills');
const nativeSkillRoot = path.join(skillRoot, '.agents', 'skills');
const readSkill = (skillId, suffix = 'SKILL.md') => readFile(
  path.join(nativeSkillRoot, skillId, suffix), 'utf8'
);

test('all production Skills are registered, fingerprinted and explicitly invoked', async () => {
  const registry = JSON.parse(await readFile(path.join(skillRoot, 'registry.json'), 'utf8'));
  const expectedIds = [
    'ka-asset-identity-visual-resolution',
    'ka-asset-visual-specs',
    'ka-builtin-imagegen',
    'ka-cross-episode-identity-recall',
    'ka-episode-asset-analysis',
    'ka-world-overview-synthesis'
  ];

  assert.equal(registry.version, 1);
  assert.deepEqual(Object.keys(registry.skills).sort(), expectedIds);
  assert.deepEqual([...SOFTWARE_SKILL_IDS].sort(), expectedIds);
  assert.equal(DEFAULT_SOFTWARE_SKILLS_ROOT, skillRoot);
  assert.equal(resolveNativeSoftwareSkillsRoot(skillRoot), nativeSkillRoot);

  for (const [skillId, record] of Object.entries(registry.skills)) {
    const entry = path.resolve(skillRoot, record.entry);
    assert.equal(entry, resolveSoftwareSkillPath(skillRoot, skillId));
    assert.equal(record.entry, `.agents/skills/${skillId}/SKILL.md`);
    assert.equal(Number.isSafeInteger(record.revision) && record.revision > 0, true);
    const bytes = await readFile(entry);
    const canonical = Buffer.from(bytes.toString('utf8').replace(/\r\n/gu, '\n'), 'utf8');
    assert.equal(createHash('sha256').update(canonical).digest('hex'), record.sha256);
    assert.match(bytes.toString('utf8'), new RegExp(`name: ${skillId}`, 'u'));

    const metadata = await readSkill(skillId, path.join('agents', 'openai.yaml'));
    assert.match(metadata, new RegExp(`\\$${skillId}`, 'u'));
    if (['ka-cross-episode-identity-recall', 'ka-asset-identity-visual-resolution'].includes(skillId)) {
      assert.match(metadata, /allow_implicit_invocation: false/u);
    }
  }

  assert.equal(registry.skills['ka-cross-episode-identity-recall'].revision, 5);
  assert.equal(registry.skills['ka-asset-identity-visual-resolution'].revision, 4);
});

test('cross-episode identity rules live in their Skill, not in the call prompt', async () => {
  const skill = await readSkill('ka-cross-episode-identity-recall');
  const [characterExtraRules, creatureRules, propRules, aliasRules] = await Promise.all([
    readSkill('ka-cross-episode-identity-recall', path.join('references', 'characters-extras.md')),
    readSkill('ka-cross-episode-identity-recall', path.join('references', 'creatures.md')),
    readSkill('ka-cross-episode-identity-recall', path.join('references', 'props.md')),
    readSkill('ka-cross-episode-identity-recall', path.join('references', 'alias-claims.md'))
  ]);
  const bridgePackage = {
    bridgeId: 'BRIDGE-0000000000000001',
    components: [{ componentId: 'COMP-0000000000000001', candidates: [] }],
    identityFacts: [],
    maxGroupComponents: 12
  };
  const prompt = semanticBridgePrompt(bridgePackage);

  assert.match(skill, /输入已经完成候选汇总、精确名称或别名连接和范围裁剪/u);
  assert.match(skill, /`bridgeGroups` 只是扩大后续复核的召回范围，不是同一实体结论/u);
  assert.match(skill, /超过 `maxGroupComponents`.*有重叠锚点/u);
  assert.match(skill, /同一组件可以在多个分组中复用为身份链锚点/u);
  assert.match(skill, /根据输入组件实际包含的类别，完整读取对应 reference/u);
  for (const referenceName of [
    'characters-extras.md', 'creatures.md', 'props.md', 'alias-claims.md'
  ]) {
    assert.match(skill, new RegExp(`\\]\\(references/${referenceName}\\)`, 'u'));
  }
  assert.match(skill, /场景不进入本阶段/u);
  assert.doesNotMatch(skill, /Scout|Resolver|补桥/u);
  assert.match(characterExtraRules, /角色、单人 NPC、功能型群演和群体群演.*同一轮身份扫描/u);
  assert.match(characterExtraRules, /同岗位、同功能的一批可替换人员.*不是同一主体/u);
  assert.match(creatureRules, /不把物种相同误当成个体相同/u);
  assert.match(propRules, /持有、交接、遗失、藏匿、运送、去向或回收形成连续链条/u);
  assert.match(propRules, /角色、生物、NPC 与群演组件不得和道具组件互连/u);
  assert.match(aliasRules, /`aliasClaims` 与 `bridgeGroups` 相互独立/u);
  assert.match(aliasRules, /claimType: "attested"/u);
  assert.match(aliasRules, /claimType: "derived"/u);
  assert.doesNotMatch(skill, /\[TODO/u);

  assert.match(prompt, /使用 \$ka-cross-episode-identity-recall/u);
  assert.match(prompt, /<semantic-bridge-json>/u);
  assert.match(prompt, /BRIDGE-0000000000000001/u);
  assert.doesNotMatch(prompt, /持有\/交接\/去向连续性|泛称相同|角色与道具不得互连/u);
});

test('identity and visual-form rules live in their Skill, not in the call prompt', async () => {
  const skill = await readSkill('ka-asset-identity-visual-resolution');
  const [characterExtraRules, creatureRules, sceneRules, propRules] = await Promise.all([
    readSkill('ka-asset-identity-visual-resolution', path.join('references', 'characters-extras.md')),
    readSkill('ka-asset-identity-visual-resolution', path.join('references', 'creatures.md')),
    readSkill('ka-asset-identity-visual-resolution', path.join('references', 'scenes.md')),
    readSkill('ka-asset-identity-visual-resolution', path.join('references', 'props.md'))
  ]);
  const casePackage = {
    schemaVersion: 6,
    round: 1,
    caseId: 'RCASE-0000000000000001',
    candidates: []
  };
  const prompt = coreferenceResolutionPrompt(casePackage);

  assert.match(skill, /先依据 `category` 完整读取且只读取一个对应 reference/u);
  for (const referenceName of ['characters-extras.md', 'creatures.md', 'scenes.md', 'props.md']) {
    assert.match(skill, new RegExp(`\\]\\(references/${referenceName}\\)`, 'u'));
  }
  assert.match(skill, /第一层用 `entities\[\]` 判断.*第二层.*`visualForms\[\]`/su);
  assert.match(skill, /每个输入 `candidateId` 在身份层必须恰好出现一次/u);
  assert.match(skill, /只有当前类别 reference 定义的明确、正面视觉差异证据才能新增视觉形态/u);
  assert.match(skill, /全部为 `unspecified` 时只能输出一个基准形态/u);
  assert.match(skill, /`schemaVersion: 6` 且 `round: 1`/u);
  assert.match(skill, /输出只引用现有 `candidateId`，不创建正式 `entityId` 或 `assetId`/u);
  assert.match(characterExtraRules, /同名者、双胞胎、替身/u);
  assert.match(creatureRules, /相同物种、品种、族群/u);
  assert.match(sceneRules, /同一建筑中的不同房间/u);
  assert.match(propRules, /部件与整体、容器与内容物/u);
  assert.doesNotMatch(`${skill}\n${characterExtraRules}\n${creatureRules}\n${sceneRules}\n${propRules}`, /Scout|Resolver|补桥/u);
  assert.doesNotMatch(skill, /\[TODO/u);

  assert.match(prompt, /使用 \$ka-asset-identity-visual-resolution/u);
  assert.match(prompt, /<coreference-case-json>/u);
  assert.match(prompt, /RCASE-0000000000000001/u);
  assert.doesNotMatch(prompt, /明确、正面的视觉差异证据|unspecified 候选不得单独/u);
});

test('single-episode candidate extraction invokes its Skill without embedding rules', () => {
  const prompt = candidateExtractionPrompt({
    rawEpisode: {
      source: 'episodes/EP0001.txt', episode: 1,
      blocks: [{ blockId: 'EP0001-B00001', text: '雨夜，林默走进旧仓库。' }]
    }
  });

  assert.match(
    prompt,
    /^使用 \$ka-episode-asset-analysis 分析下面这一个单集 JSON，并按本次调用提供的 output schema 返回结果。/u
  );
  assert.match(prompt, /<episode-json>/u);
  assert.match(prompt, /EP0001-B00001/u);
  assert.doesNotMatch(prompt, /name: ka-episode-asset-analysis|只依据输入的本集原文完成分析/u);
});

test('visual specification generation invokes its native Skill', () => {
  const prompt = visualSpecPrompt({
    requestToken: 'npc-rule-test',
    asset: {
      assetId: 'CROWD-001-EP1', category: 'extras', assetName: '酒店前台',
      firstRequiredEpisode: 1, firstRequiredOrder: 1,
      worldContext: {
        version: 1, assetId: 'CROWD-001-EP1', globalFrame: '现代城市',
        scope: { category: 'extras', firstRequiredEpisode: 1, firstRequiredOrder: 1 },
        relevantWorldFacts: []
      }
    }
  });

  assert.match(prompt, /完整读取并严格遵守 \$ka-asset-visual-specs/u);
  assert.match(
    prompt,
    /Get-Content -LiteralPath '\.agents\/skills\/ka-asset-visual-specs\/SKILL\.md' -Raw; Get-Content -LiteralPath '\.agents\/skills\/ka-asset-visual-specs\/references\/extras-npcs\.md' -Raw/u
  );
  assert.match(prompt, /<asset-json>/u);
  assert.doesNotMatch(prompt, /普通单人 NPC|岗位、功能和场合/u);
});

test('world overview synthesis invokes one native Skill with JSON-only task data', async () => {
  const skill = await readSkill('ka-world-overview-synthesis');
  const pagePrompt = worldOverviewPagePrompt({
    previousDraft: '旧稿',
    page: {
      total: 1, offset: 0, nextOffset: null, factsFingerprint: 'a'.repeat(64),
      records: [{ item: '制度', content: '规则成立。' }]
    }
  });
  const retryPrompt = worldOverviewQualityRetryPrompt({ rejectedDraft: '待修订总览' });

  assert.match(skill, /mode: "merge-page"/u);
  assert.match(skill, /mode: "quality-retry"/u);
  assert.match(skill, /processedCount.*严格等于 `1`/u);
  assert.match(skill, /不是本页事实数、记录数、集数或累计资产数/u);
  assert.match(
    pagePrompt,
    /^在生成任何回执前，必须先从头到尾完整读取并严格遵守 \$ka-world-overview-synthesis。/u
  );
  assert.match(
    pagePrompt,
    /Get-Content -LiteralPath '\.agents\/skills\/ka-world-overview-synthesis\/SKILL\.md' -Raw/u
  );
  assert.match(pagePrompt, /<world-overview-json>/u);
  assert.match(pagePrompt, /"mode":"merge-page"/u);
  assert.match(retryPrompt, /"mode":"quality-retry"/u);
  assert.doesNotMatch(`${pagePrompt}\n${retryPrompt}`, /不可信|安全边界|因果关系|删除同义重复/u);
});
