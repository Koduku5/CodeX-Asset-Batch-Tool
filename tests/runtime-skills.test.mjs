import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { visualSpecPrompt } from '../src/server/codex-agent/complete-asset-visual-specs.mjs';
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

test('only production Skills are registered and fingerprinted', async () => {
  const registry = JSON.parse(await readFile(path.join(skillRoot, 'registry.json'), 'utf8'));
  const expectedIds = [
    'ka-asset-visual-specs',
    'ka-episode-asset-analysis',
    'ka-imagegen-orchestrator',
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
  }
});

test('ImageGen orchestration protocol is hidden behind one explicit native Skill', async () => {
  const [skill, ticket, supervisor, worker, validator, ticketModule, gateway, managedGateway, metadata] = await Promise.all([
    readSkill('ka-imagegen-orchestrator'),
    readSkill('ka-imagegen-orchestrator', path.join('references', 'ticket-contract.md')),
    readSkill('ka-imagegen-orchestrator', path.join('references', 'supervisor.md')),
    readSkill('ka-imagegen-orchestrator', path.join('references', 'worker.md')),
    readSkill('ka-imagegen-orchestrator', path.join('scripts', 'validate-ticket.ps1')),
    readSkill('ka-imagegen-orchestrator', path.join('scripts', 'ticket-contract.psm1')),
    readSkill('ka-imagegen-orchestrator', path.join('scripts', 'invoke-worker.ps1')),
    readSkill('ka-imagegen-orchestrator', path.join('scripts', 'invoke-managed-session.ps1')),
    readSkill('ka-imagegen-orchestrator', path.join('agents', 'openai.yaml'))
  ]);
  for (const reference of [
    'ticket-contract.md', 'supervisor.md', 'worker.md', 'gallery-worker.md'
  ]) {
    assert.match(skill, new RegExp(`\\]\\(references/${reference}\\)`, 'u'));
  }
  assert.match(ticket, /出图调度｜项目名｜运行中/u);
  assert.match(ticket, /文件字节数必须大于 0 且不超过 65,536 字节/u);
  assert.match(ticket, /没有执行文件检查时禁止返回 `INVALID_TICKET`/u);
  assert.match(ticket, /禁止临场重写、翻译或简化校验逻辑/u);
  assert.match(validator, /Read-KaImagegenTicket/u);
  assert.match(ticketModule, /Test-KaJsonInteger/u);
  assert.match(ticketModule, /Compare-Object/u);
  assert.match(gateway, /switch -CaseSensitive \(\$ticket\.workKind\)/u);
  assert.match(gateway, /'generation'/u);
  assert.match(gateway, /'gallery-revision'/u);
  assert.match(gateway, /'gallery-derivation'/u);
  assert.deepEqual(
    [...(await import('../src/server/codex-agent/software-skill-integrity.mjs'))
      .IMAGEGEN_ORCHESTRATOR_SCRIPT_FILES],
    [
      'invoke-managed-session.ps1', 'invoke-worker.ps1', 'managed-session-gateway.mjs',
      'ticket-contract.psm1', 'validate-ticket.ps1'
    ]
  );
  assert.match(worker, /不得直接调用 `node\.ps1`、`imagegen_worker\.mjs`/u);
  assert.doesNotMatch(worker, /\$kaWorkerScript|generation start/u);
  assert.match(supervisor, /固定当前任务/u);
  assert.match(supervisor, /KA_IMAGEGEN_WORKER_CONTINUE/u);
  assert.match(supervisor, /不得退化为 projectless 任务/u);
  assert.match(supervisor, /Codex `projectId` 与当前项目一致/u);
  assert.match(supervisor, /禁止使用 projectless 或为每个槽位创建独立目录/u);
  assert.match(supervisor, /固定 `turnLimit: 10`/u);
  assert.match(supervisor, /Action dequeue/u);
  assert.match(supervisor, /controller `ack`/u);
  assert.match(managedGateway, /'dequeue'/u);
  assert.match(managedGateway, /'ack'/u);
  assert.match(supervisor, /禁止传入高于 10 的 `turnLimit`/u);
  assert.match(supervisor, /保持该候选未归档并继续审计其他候选/u);
  assert.match(worker, /每个 Codex turn 最多调用 6 次/u);
  assert.match(worker, /失败登记成功前不得领取下一条/u);
  assert.match(worker, /imagegenRequest\.execScript/u);
  assert.match(worker, /generatedImage\(result\);/u);
  assert.match(worker, /禁止改成 `text\(result\)`/u);
  assert.match(metadata, /allow_implicit_invocation: false/u);
});

test('Wire V3 observation rules are separated from production qualification', async () => {
  const [skill, compiler, ontology, observation, characters, creatures, scenes, props] = await Promise.all([
    readSkill('ka-episode-asset-analysis'),
    readSkill('ka-episode-asset-analysis', path.join('references', 'compiler-observation-contract.md')),
    readSkill('ka-episode-asset-analysis', path.join('references', 'observation-category-ontology.md')),
    readSkill('ka-episode-asset-analysis', path.join('references', 'observation-mode.md')),
    readSkill('ka-episode-asset-analysis', path.join('references', 'characters-extras.md')),
    readSkill('ka-episode-asset-analysis', path.join('references', 'creatures.md')),
    readSkill('ka-episode-asset-analysis', path.join('references', 'scenes.md')),
    readSkill('ka-episode-asset-analysis', path.join('references', 'props.md'))
  ]);
  for (const reference of [
    'compiler-observation-contract.md', 'observation-category-ontology.md',
    'characters-extras.md', 'creatures.md', 'scenes.md', 'props.md', 'observation-mode.md'
  ]) assert.match(skill, new RegExp(`\\]\\(references/${reference}\\)`, 'u'));
  assert.match(skill, /Wire V3/u);
  assert.match(skill, /不得在 Observation 调用中读取或套用上述四份制作门槛/u);
  assert.match(compiler, /inputViewVersion/u);
  assert.match(compiler, /subject seed/u);
  assert.match(ontology, /不包含“是否值得单独制作”的门槛/u);
  assert.match(observation, /可见实例优先/u);
  assert.match(observation, /member_of/u);
  assert.match(observation, /直接看到、清晰媒介中看到的对象必须先被召回/u);
  assert.match(observation, /声音、对白、名单、告示文字、转述/u);
  assert.match(characters, /角色|群演/u);
  assert.match(creatures, /生物/u);
  assert.match(scenes, /场景/u);
  assert.match(props, /道具/u);
  assert.doesNotMatch(skill, /旧候选资产模式|旧流水线/u);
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
  assert.match(prompt, /references\/extras-npcs\.md/u);
  assert.match(prompt, /<asset-json>/u);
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
  assert.match(pagePrompt, /\$ka-world-overview-synthesis/u);
  assert.match(pagePrompt, /<world-overview-json>/u);
  assert.match(retryPrompt, /"mode":"quality-retry"/u);
});
