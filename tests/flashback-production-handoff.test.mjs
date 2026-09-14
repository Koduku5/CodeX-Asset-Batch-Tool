import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSoftwareWorkspace } from '../src/server/software-workspace.mjs';
import { createScreenplayPipelineSupervisor } from '../src/server/screenplay-pipeline-supervisor.mjs';
import { readProductionWorkbench } from '../src/server/production-workbench-service.mjs';
import { IdentitySealStore } from '../src/server/screenplay-pipeline/identity-seal-store.mjs';
import { projectApprovedAssetIdentities } from '../src/server/screenplay-pipeline/approved-formal-boundary.mjs';
import { writeCurrentFormalAssets } from '../src/server/screenplay-pipeline/current-formal-assets.mjs';
import { createOccurrenceFactsDocument, validateOccurrenceFactsDocument } from '../src/server/screenplay-pipeline/occurrence-facts-store.mjs';
import { installScreenplayAgentPromptFixtures } from './fixtures/screenplay-agent-prompts.mjs';
import { linkedEpisodeSessionFixture } from './fixtures/linked-episode-session.mjs';

const categories = ['people', 'scenes', 'props', 'creatures'];
const lines = {
  present: '小明站在大厅中。', memory: '闪回画面：小明站在旧学校的操场上。',
  child: '另一次闪回画面：童年小明穿红色童装。',
  prop: '闪回画面：小明举起铜铃，摇响铜铃。', creature: '闪回画面：白狼从操场跑过。',
  mentioned: '小明说：“我听说过龙宫和金龙。”', returned: '回到现在，小明仍站在大厅。'
};

test('all four live extraction prompts explicitly retain rendered flashbacks for production', async () => {
  for (const category of categories) {
    const prompt = await readFile(`engine/assets/剧本资产分析/候选提取/${category}.md`, 'utf8');
    assert.match(prompt, /闪回.*下游制片/, category);
    assert.match(prompt, /仅被提及.*未呈现/, category);
  }
});

test('rendered flashback assets survive independent extraction, review, seal and formal workbench', { timeout: 30000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ka-flashback-handoff-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = join(root, 'engine');
  await installScreenplayAgentPromptFixtures(engineRoot);
  await writeFile(join(engineRoot, 'assets/catalog.json'), '{}');
  for (const category of categories) await writeFile(join(engineRoot, `assets/剧本资产分析/候选提取/${category}.md`),
    await readFile(`engine/assets/剧本资产分析/候选提取/${category}.md`));
  const workspace = createSoftwareWorkspace({ softwareRoot: join(root, 'software'), engineRoot });
  const quote = text => ({ sceneIndex: 1, text });
  const scope = (basis, texts) => ({ basis, appliesTo: texts.map(quote), temporaryStates: [] });
  const form = (proposedName, texts, scopes, description = '') => ({ proposedName, existingVisualId: null,
    scriptSetting: '', scriptSettingEvidence: [], visualDescription: description,
    evidence: description ? [quote(lines.child)] : [], occurrenceFacts: texts.map(quote), visualScope: scopes });
  const entity = (name, visualForms, person = false) => ({ name, aliases: [], evidence: [], revision: null,
    existingEntityId: null, visualForms, ...(person ? { category: 'characters', subjectKind: 'individual',
      identityFacts: [], relationships: [] } : {}) });
  const expected = {
    people: [entity('小明', [
      form('默认形态', [lines.present, lines.memory, lines.prop, lines.returned], [
        scope('observation', [lines.present, lines.returned]), scope('recollection', [lines.memory, lines.prop])]),
      form('红色童装', [lines.child], scope('recollection', [lines.child]), '红色童装')], true)],
    scenes: [entity('大厅', [form('大厅【内景】', [lines.present, lines.returned], scope('observation', [lines.present, lines.returned]))]),
      entity('旧学校', [form('旧学校', [lines.memory], scope('recollection', ['【插入闪回】', lines.memory, '【闪回结束】']))])],
    props: [entity('铜铃', [form('铜铃', [lines.prop], scope('recollection', [lines.prop]))])],
    creatures: [entity('白狼', [form('白狼', [lines.creature], scope('recollection', [lines.creature]))])]
  };
  const seen = [];
  const supervisor = createScreenplayPipelineSupervisor({ workspace,
    runEpisodeSession: linkedEpisodeSessionFixture((task, input) => {
      assert.equal(input.phase, 'extract', 'no extra parent model round');
      for (const text of Object.values(lines)) assert.ok(input.episode.text.includes(text), `${task.category} lost source ${text}`);
      seen.push(task.category);
      return { entities: structuredClone(expected[task.category]) };
    }) });
  const { projectId } = await supervisor.createProject({ displayName: '闪回制片闭环', screenplay: {
    filename: 'flashback.txt', buffer: Buffer.from(['第1集', '1-1 日 内 大厅', lines.present, '【插入闪回】',
      lines.memory, lines.child, lines.prop, lines.creature, '【闪回结束】', lines.mentioned, lines.returned].join('\n')) } });
  await supervisor.start({ projectId });
  await supervisor.runScheduler({ projectId, operationId: 'flashback-extract' });
  assert.deepEqual(seen.sort(), [...categories].sort(), 'exactly one dispatch per category');
  const project = await workspace.getProject(projectId);
  const assertHandoff = workbench => {
    assert.equal(workbench.assets.length, 6);
    const byName = name => workbench.assets.find(asset => asset.assetName === name);
    for (const [name, text] of [['小明【默认形态】', lines.memory], ['小明【红色童装】', lines.child],
      ['旧学校', lines.memory], ['铜铃', lines.prop], ['白狼', lines.creature]]) {
      const asset = byName(name);
      assert.ok(asset, `missing production asset: ${name}`);
      assert.ok(asset.occurrences.some(fact => fact.text === text && fact.sourceSpan && fact.sourceFingerprint), name);
    }
    assert.equal(byName('小明【默认形态】').occurrences.length, 4);
    assert.equal(byName('小明【红色童装】').occurrences.length, 1);
    assert.equal(byName('小明【默认形态】').entityId, byName('小明【红色童装】').entityId);
    assert.ok(!workbench.assets.some(asset => /龙宫|金龙/.test(asset.assetName)));
    assert.ok(!workbench.assets.flatMap(asset => asset.occurrences).some(fact => /^【.*】$/.test(fact.text)));
  };
  assertHandoff(await readProductionWorkbench(project));
  const review = await supervisor.startReview({ projectId });
  assert.equal(review.unresolvedCases.length, 0);
  assertHandoff(await readProductionWorkbench(project));
  await supervisor.sealReview({ projectId, operationId: 'flashback-seal', sourceRevision: review.draft.reference });
  assertHandoff(await readProductionWorkbench(project));
  const seal = await new IdentitySealStore(project.projectRoot).readCurrent();
  const catalog = createOccurrenceFactsDocument(seal);
  validateOccurrenceFactsDocument(catalog);
  for (const text of [lines.memory, lines.child, lines.prop, lines.creature]) {
    assert.ok(catalog.facts.some(fact => fact.text === text && seal.assets.some(asset => asset.assetId === fact.assetId)));
  }
  await writeCurrentFormalAssets(project.projectRoot, { expectedSha256: null, operationId: 'flashback-publish',
    assets: projectApprovedAssetIdentities(seal).map(asset => ({ ...asset, productionNotes: `制作 ${asset.assetName}` })) });
  const formal = await readProductionWorkbench(project);
  assert.equal(formal.sourceKind, 'formal');
  assertHandoff(formal);
  assert.ok(formal.assets.every(asset => asset.assetId && asset.productionNotes));
});
