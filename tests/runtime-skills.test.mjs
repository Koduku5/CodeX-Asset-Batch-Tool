import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { visualSpecPrompt } from '../src/server/codex-agent/complete-asset-visual-specs.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skillRoot = path.join(root, 'skills');

test('software-level skills are separate, fingerprinted and keep ImageGen out of the SDK skill', async () => {
  const registry = JSON.parse(await readFile(path.join(skillRoot, 'registry.json'), 'utf8'));
  assert.equal(registry.version, 1);
  assert.deepEqual(Object.keys(registry.skills).sort(), [
    'ka-builtin-imagegen',
    'ka-episode-asset-analysis',
    'ka-script-pipeline'
  ]);
  for (const [name, record] of Object.entries(registry.skills)) {
    const entry = path.resolve(skillRoot, record.entry);
    assert.equal(entry.startsWith(`${skillRoot}${path.sep}`), true);
    const bytes = await readFile(entry);
    const canonicalBytes = Buffer.from(bytes.toString('utf8').replace(/\r\n/gu, '\n'), 'utf8');
    assert.equal(createHash('sha256').update(canonicalBytes).digest('hex'), record.sha256);
    assert.match(bytes.toString('utf8'), new RegExp(`name: ${name}`, 'u'));
  }
  const pipeline = await readFile(path.join(skillRoot, 'ka-script-pipeline', 'SKILL.md'), 'utf8');
  const episodeAnalysis = await readFile(
    path.join(skillRoot, 'ka-episode-asset-analysis', 'SKILL.md'),
    'utf8'
  );
  const imagegen = await readFile(path.join(skillRoot, 'ka-builtin-imagegen', 'SKILL.md'), 'utf8');
  assert.equal(registry.skills['ka-builtin-imagegen'].revision, 13);
  assert.match(pipeline, /禁止领取内置出图任务/u);
  assert.match(pipeline, /ka-episode-asset-analysis/u);
  assert.doesNotMatch(pipeline, /asset-type-rules\.md|prompt-writing\.md/u);
  assert.match(episodeAnalysis, /name: ka-episode-asset-analysis/u);
  assert.match(episodeAnalysis, /只依据输入的本集原文完成分析/u);
  assert.match(episodeAnalysis, /characters.*creatures.*extras.*scenes.*props/su);
  assert.match(episodeAnalysis, /提取原文在本集画面中实际呈现的具体视觉对象/u);
  assert.match(episodeAnalysis, /姓名、台词或人物表登记都不能单独证明视觉出场/u);
  assert.match(episodeAnalysis, /`characters`：主角和需要保持身份连续的重要人形角色/u);
  assert.match(episodeAnalysis, /`extras`：画面中呈现、但不属于重要角色的单人 NPC 或群体/u);
  assert.match(episodeAnalysis, /候选至少有一处非 `mentioned_only` 状态/u);
  assert.match(episodeAnalysis, /服装、伤势、年龄、变身阶段或场景状态写入 `scriptSetting`/u);
  assert.doesNotMatch(episodeAnalysis, /identityAnchors|anchorType|normalizedValue/u);
  assert.doesNotMatch(episodeAnalysis, /build_workbook|image_gen|asset-type-rules|案件包|跨集消解|事务锁|后续案件|worker/u);
  assert.match(imagegen, /Codex SDK、Codex CLI、Node sidecar 和 \.NET Bridge 都不得代替/u);
  assert.match(imagegen, /promptSpec\.agentPlaceholderContract/u);
  assert.match(imagegen, /即使为空也不得补写、润色或重算/u);
  assert.match(imagegen, /`revision-worker`/u);
  assert.match(imagegen, /job\.operation="derivation"/u);
  assert.match(imagegen, /job\.outputPurpose="turnaround"/u);
  assert.match(imagegen, /get_next_image_revision_job\.mjs/u);
  assert.match(imagegen, /update_image_revision_progress\.mjs/u);
  assert.match(imagegen, /恰好为 `\[job\.sourceImage\]`/u);
  assert.match(imagegen, /usedPrompt.*逐字精确 Prompt/su);
  assert.match(imagegen, /禁止改写以下任何文本，使用 image_gen 生成/u);
  assert.match(imagegen, /禁止把长 Prompt 放入 shell 参数/u);
  assert.match(imagegen, /image-generation-worker-receipt/u);
  assert.match(imagegen, /resumePhase/u);
  assert.match(imagegen, /image_generation_end\.payload\.revised_prompt/u);
  assert.match(imagegen, /record_imagegen_prompt_evidence\.mjs/u);
  assert.match(imagegen, /--execution-id <执行会话编号>/u);
  assert.match(imagegen, /\.pipeline\.execution\.lock/u);
  assert.match(imagegen, /禁止把 Prompt 放入 shell 参数、环境变量/u);
  assert.match(imagegen, /cache\/图库\/receipts\/<imageId>\.json/u);
  assert.match(imagegen, /cache\/图库\/blobs\/<sha256 前两位>\/<sha256>\.png/u);
  assert.equal((await stat(path.join(root, 'engine', 'scripts'))).isDirectory(), true);
  assert.equal((await stat(path.join(root, 'engine', 'assets'))).isDirectory(), true);
  assert.match(pipeline, /\]\(references\/worldbuilding-analysis\.md\)/u);
  assert.match(imagegen, /\]\(references\/asset-type-rules\.md\)/u);
  assert.doesNotMatch(`${pipeline}\n${imagegen}`, /engine\/references/u);
});

test('ordinary single NPCs use extras without being forced into a group-only visual spec', async () => {
  const prompt = visualSpecPrompt({
    requestToken: 'npc-rule-test',
    asset: {
      assetId: 'CROWD-001-EP1', category: 'extras', assetName: '酒店前台',
      firstRequiredEpisode: 1, firstRequiredOrder: 1,
      worldContext: {
        version: 1, assetId: 'CROWD-001-EP1', globalFrame: '现代城市',
        scope: { category: 'extras', firstRequiredEpisode: 1, firstRequiredOrder: 1 },
        relevantWorldFacts: [], retrievalSummary: {
          sourceFactCount: 0, matchedFactCount: 0, selectedFactCount: 0,
          omittedAsDuplicate: 0, truncated: false
        }
      }
    }
  });
  assert.match(prompt, /普通单人 NPC.*岗位、功能和场合/u);
  assert.match(prompt, /不把普通面孔固化成专属身份/u);
  assert.match(prompt, /relevantWorldFacts/u);
  assert.doesNotMatch(prompt, /"worldOverview"/u);

  const crowdFragment = await readFile(path.join(
    root, 'engine', 'assets', '图片生成', 'prompts', 'fragments', 'asset-types', 'crowd.json'
  ), 'utf8');
  assert.match(crowdFragment, /可替换背景人物或群体视觉体系/u);
  assert.match(crowdFragment, /普通单人 NPC.*不固定专属面孔/u);
});
