import { linkedEpisodeSessionFixture } from './linked-episode-session.mjs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createSoftwareWorkspace } from '../../src/server/software-workspace.mjs';
import { createScreenplayPipelineSupervisor } from '../../src/server/screenplay-pipeline-supervisor.mjs';
import { SeriesAssetLibrary } from '../../src/server/series-assets.mjs';
import { readScreenplayPipelineState } from '../../src/server/screenplay-pipeline/state-store.mjs';
import { readEpisodeCandidateResults } from '../../src/server/screenplay-pipeline/episode-candidate-store.mjs';
import { buildEpisodeAssetDirectory } from '../../src/server/screenplay-pipeline/episode-asset-directory.mjs';
import { readDirectorySeriesSnapshot } from '../../src/server/screenplay-pipeline/directory-series-context.mjs';
import { jsonSha256 } from '../../src/server/screenplay-pipeline/episode-candidate-schema.mjs';
import { screenplayPipelinePaths } from '../../src/server/screenplay-pipeline/contracts.mjs';
import { installScreenplayAgentPromptFixtures } from './screenplay-agent-prompts.mjs';

export const WORKBENCH_SOURCE = [
  '第一集 密函', '第1场 书房', '小明穿黑色校服，袖口有银线。', '小明取出密函，银线显露他的身份。',
  '老王穿灰色常服，认出密函上的印记。',
  '第二集 礼堂', '第1场 礼堂', '小明换上白色礼服。',
  '第三集 揭晓', '第1场 城门', '小明再穿黑色校服，银线成为通关凭证。'
].join('\n');

export async function createWorkbenchFixture(root, { ambiguous = false, evidenceFanout = 0, worldPorts = {} } = {}) {
  const engineRoot = join(root, 'engine');
  await installScreenplayAgentPromptFixtures(engineRoot);
  await writeFile(join(engineRoot, 'assets/catalog.json'), '{}\n');
  const workspace = createSoftwareWorkspace({ softwareRoot: join(root, 'software'), engineRoot });
  await mkdir(workspace.workspaceRoot, { recursive: true });
  const library = new SeriesAssetLibrary(workspace.workspaceRoot);
  const series = await library.create('工作台真实证据样例');
  const season = await library.publish({ settings: { enabled: true, seriesId: series.seriesId, seasonNumber: 1 },
    snapshot: series, projectId: 'source-s1', sealId: 'source-seal', assets: [{
      assetId: 'CHAR-001-EP1-S01', entityKey: 'old-wang', entityId: '', entityName: '老王', category: 'characters',
      aliases: [], decision: 'new', assetName: '老王【灰色常服】', scriptSetting: '老王穿灰色常服。'
    }] });
  const data = await library.read(series.seriesId);
  data.visuals[0].productionNotes = '来源季完整制作说明：灰色棉麻常服，扣位保持原设计。';
  await writeFile(join(await library.path(series.seriesId), 'library.json'), JSON.stringify(data));
  const capability = { model: 'workbench-fixture', contractRevision: 'app-server-model-capability-v1',
    tokenizerFingerprint: 'e'.repeat(64), contextWindowTokens: 32768, outputReservationTokens: 1024 };
  const capabilityFingerprint = createHash('sha256').update('ka-world-model-capability-v1\0')
    .update(JSON.stringify(capability)).digest('hex');
  const calls = { extraction: 0, merge: 0, narrative: 0, world: 0 };
  const supervisor = createScreenplayPipelineSupervisor({ workspace, categoryPipelines: true,
    worldTargetModel: capability.model,
    resolveWorldModelCapability: async () => ({ ...capability, capabilityFingerprint }),
    measureWorldInvocation: async (request) => ({ model: request.model,
      capabilityFingerprint: request.capabilityFingerprint, certainty: 'upper_bound', inputTokensUpperBound: 2048 }),
    reconcileWorldTurn: worldPorts.reconcileWorldTurn,
    runWorldTurn: worldPorts.runWorldTurn ?? (async (input) => {
      calls.world++;
      await input.recordInvocationIdentity({ threadId: 'world-thread', turnId: 'world-turn', threadMode: 'new_thread' });
      return { status: 'completed', threadId: 'world-thread', turnId: 'world-turn', toolCalls: [],
        output: { genre: '悬疑', content: '密函与银线构成身份验证规则。\n城门守卫据此确认通行资格。' } };
    }),
    runEpisodeSession: linkedEpisodeSessionFixture((task, episode) => {
      const input = { ...episode, category: task.category };
      calls.extraction++;
      const quote = (text) => ({ sceneIndex: input.episode.scenes[0].sceneIndex, text });
      const black = input.episodeIndex !== 2;
      const text = input.episodeIndex === 1 ? '小明穿黑色校服，袖口有银线。'
        : input.episodeIndex === 2 ? '小明换上白色礼服。' : ambiguous
          ? '黑帽男子穿黑色校服，银线与小明袖口相同。' : '小明再穿黑色校服，银线成为通关凭证。';
      const subject = ambiguous && input.episodeIndex === 3 ? '黑帽男子' : '小明';
      const people = [{ name: subject, aliases: [], evidence: [quote(text)],
        visualForms: [{ proposedName: black ? '黑色校服' : '白色礼服',
          scriptSetting: text, evidence: input.episodeIndex === 1 ? [quote(text), quote('小明取出密函，银线显露他的身份。')] : [quote(text)],
          occurrenceFacts: input.episodeIndex === 1 ? [quote(text), quote('小明取出密函，银线显露他的身份。'),
            ...Array.from({ length: evidenceFanout }, (_, index) => quote(`小明第${index + 1}次核验银线身份。`))]
            : input.episodeIndex === 2 ? [quote(text), ...Array.from({ length: evidenceFanout }, (_, index) => quote(`小明穿白色礼服完成第${index + 1}次礼堂核验。`))]
              : [quote(text)],
          scriptSettingEvidence: [quote(text)] }] },
      ...(input.episodeIndex === 1 ? [{ name: '老王', aliases: [], evidence: [quote('老王穿灰色常服，认出密函上的印记。')],
        visualForms: [{ proposedName: '灰色常服', scriptSetting: '老王穿灰色常服，认出密函上的印记。',
          evidence: [quote('老王穿灰色常服，认出密函上的印记。')] }] }] : [])];
      const sceneName = ['', '书房', '礼堂', '城门'][input.episodeIndex];
      const entities = input.category === 'people' ? people : input.category === 'scenes' ? [{
        name: sceneName, aliases: [], evidence: [quote(text)],
        visualForms: [{ proposedName: `${sceneName}【内景】`, scriptSetting: '', evidence: [],
          occurrenceFacts: [quote(text)], scriptSettingEvidence: [], visualDescription: '' }]
      }] : [];
      for (const entity of entities) {
        if (input.category === 'people') {
          entity.category = 'characters'; entity.subjectKind = 'individual';
          entity.identityFacts = []; entity.relationships = [];
        }
        entity.revision = null;
        const existing = input.directory?.entities.find(item => item.name === entity.name);
        entity.existingEntityId = existing?.entityId ?? null;
        for (const visual of entity.visualForms) {
          visual.occurrenceFacts ??= visual.evidence;
          visual.scriptSettingEvidence ??= visual.evidence;
          visual.visualDescription ??= visual.scriptSetting.includes('灰色常服') ? '灰色常服'
            : visual.scriptSetting.includes('白色礼服') ? '白色礼服' : '黑色校服';
          visual.existingVisualId = input.directory?.visuals.find(item => item.entityId === existing?.entityId
            && (item.label === visual.proposedName || item.assetName === `${entity.name}【${visual.proposedName}】`))?.visualId ?? null;
          visual.visualScope = { basis: input.episodeIndex === 2 ? 'explicit_change' : 'observation', appliesTo: visual.occurrenceFacts, temporaryStates: [] };
        }
      }
      return input.category === 'narrative' ? {
        narrativeEvents: [{ summary: '服装特征与身份相连',
          participants: [{ name: '小明', role: '展示身份', evidence: [quote(text)] }], evidence: [quote(text)] }]
      } : { entities };
    }, input => ambiguous && input.episodeIndex === 3 ? [{ id: 'hat-identity', kind: 'inconsistency', category: 'people',
      instruction: '袖口银线相同，但原文未确认黑帽男子就是小明。', paths: ['/entities/0'],
      evidence: [{ sceneIndex: input.episode.scenes[0].sceneIndex, text: '黑帽男子穿黑色校服，银线与小明袖口相同。' }] }] : [])
  });
  const expandedSource = WORKBENCH_SOURCE.replace('小明取出密函，银线显露他的身份。', ['小明取出密函，银线显露他的身份。',
    ...Array.from({ length: evidenceFanout }, (_, index) => `小明第${index + 1}次核验银线身份。`)].join('\n'))
    .replace('小明换上白色礼服。', ['小明换上白色礼服。',
      ...Array.from({ length: evidenceFanout }, (_, index) => `小明穿白色礼服完成第${index + 1}次礼堂核验。`)].join('\n'));
  const created = await supervisor.createProject({ displayName: '工作台内部完整样例',
    screenplay: { filename: '工作台核对.txt', buffer: Buffer.from(ambiguous ? expandedSource
      .replace('小明再穿黑色校服，银线成为通关凭证。', '黑帽男子穿黑色校服，银线与小明袖口相同。') : expandedSource) } });
  await workspace.configureSeriesAssets(created.projectId, { enabled: true, seriesId: series.seriesId, seasonNumber: 2 });
  await supervisor.start({ projectId: created.projectId });
  await supervisor.runScheduler({ projectId: created.projectId, operationId: 'fixture-schedule' });
  const project = await workspace.getProject(created.projectId);
  if (ambiguous) {
    const { document } = await readScreenplayPipelineState(project.projectRoot, project.projectId);
    const receipts = await readEpisodeCandidateResults(project.projectRoot, document);
    const prior = receipts.at(-2)?.directory ?? null;
    const receipt = structuredClone(receipts.at(-1));
    const candidate = receipt.candidates.find(item => item.entity?.name === '黑帽男子');
    const evidence = candidate.occurrenceFacts.map(({ sceneIndex, text }) => ({ sceneIndex, text }));
    const instruction = '袖口银线相同，但原文未确认黑帽男子就是小明。';
    const finding = { id: 'hat-identity', kind: 'inconsistency', category: 'people', instruction,
      paths: ['/entities/0'], evidence };
    const reviewHash = jsonSha256(receipt.checkpoints);
    receipt.parentReview = { threadId: 'fixture-review', turnId: 'fixture-review-3', findings: [finding],
      checkpoints: receipt.checkpoints, inputHash: reviewHash, finalHash: reviewHash };
    receipt.directedResults = [{ findingId: finding.id, status: 'needs_review', reason: instruction,
      evidence, patches: [] }];
    const snapshot = await readDirectorySeriesSnapshot(project.projectRoot, document.sourceFingerprint);
    receipt.directory = buildEpisodeAssetDirectory(receipt, prior, snapshot);
    await writeFile(join(screenplayPipelinePaths(project.projectRoot).coreferenceCandidates, '第0003集.json'),
      JSON.stringify(receipt, null, 2));
    await supervisor.runScheduler({ projectId: created.projectId, operationId: 'fixture-review-baseline' });
  }
  return { root, workspace, supervisor, project, library, calls };
}
