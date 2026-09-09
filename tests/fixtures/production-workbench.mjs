import { nativeSessionFixture } from './screenplay-native-session.mjs';
import { coverageAnswerFixture, resolutionAnswerFixture } from './screenplay-resolution.mjs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createSoftwareWorkspace } from '../../src/server/software-workspace.mjs';
import { createScreenplayPipelineSupervisor } from '../../src/server/screenplay-pipeline-supervisor.mjs';
import { SeriesAssetLibrary } from '../../src/server/series-assets.mjs';
import { installScreenplayAgentPromptFixtures } from './screenplay-agent-prompts.mjs';

export const WORKBENCH_SOURCE = [
  '第一集 密函', '第1场 书房', '小明穿黑色校服，袖口有银线。', '小明取出密函，银线显露他的身份。',
  '老王穿灰色常服，认出密函上的印记。',
  '第二集 礼堂', '第1场 礼堂', '小明换上白色礼服。',
  '第三集 揭晓', '第1场 城门', '小明再穿黑色校服，银线成为通关凭证。'
].join('\n');

export async function createWorkbenchFixture(root, { ambiguous = false, worldPorts = {} } = {}) {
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
      aliases: [], decision: 'new', assetName: '老王（灰色常服）', scriptSetting: '老王穿灰色常服。'
    }] });
  const data = await library.read(series.seriesId);
  data.visuals[0].productionNotes = '来源季完整制作说明：灰色棉麻常服，扣位保持原设计。';
  await writeFile(join(await library.path(series.seriesId), 'library.json'), JSON.stringify(data));
  const capability = { model: 'workbench-fixture', contractRevision: 'app-server-model-capability-v1',
    tokenizerFingerprint: 'e'.repeat(64), contextWindowTokens: 32768, outputReservationTokens: 1024 };
  const capabilityFingerprint = createHash('sha256').update('ka-world-model-capability-v1\0')
    .update(JSON.stringify(capability)).digest('hex');
  const calls = { extraction: 0, merge: 0, narrative: 0, world: 0 };
  const supervisor = createScreenplayPipelineSupervisor({ workspace,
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
    runEpisodeSession: nativeSessionFixture((task, episode) => {
      const input = { ...episode, category: task.category };
      calls.extraction++;
      const quote = (text) => ({ sceneIndex: input.episode.scenes[0].sceneIndex, text });
      const black = input.episodeIndex !== 2;
      const text = input.episodeIndex === 1 ? '小明穿黑色校服，袖口有银线。'
        : input.episodeIndex === 2 ? '小明换上白色礼服。' : ambiguous
          ? '黑帽男子穿黑色校服，银线与小明袖口相同。' : '小明再穿黑色校服，银线成为通关凭证。';
      const subject = ambiguous && input.episodeIndex === 3 ? '黑帽男子' : '小明';
      const entities = input.category !== 'people' ? [] : [{ name: subject, aliases: [], evidence: [quote(text)],
        visualForms: [{ proposedName: black ? `${subject}（黑色校服）` : '小明（白色礼服）',
          scriptSetting: text, evidence: input.episodeIndex === 1 ? [quote(text), quote('小明取出密函，银线显露他的身份。')] : [quote(text)] }] },
      ...(input.episodeIndex === 1 ? [{ name: '老王', aliases: [], evidence: [quote('老王穿灰色常服，认出密函上的印记。')],
        visualForms: [{ proposedName: '老王（灰色常服）', scriptSetting: '老王穿灰色常服，认出密函上的印记。',
          evidence: [quote('老王穿灰色常服，认出密函上的印记。')] }] }] : [])];
      for (const entity of entities) {
        entity.category = 'characters'; entity.subjectKind = 'individual';
        for (const visual of entity.visualForms) {
          visual.occurrenceFacts = visual.evidence;
          visual.scriptSettingEvidence = visual.evidence;
          visual.visualDescription = visual.scriptSetting.includes('灰色常服') ? '灰色常服'
            : visual.scriptSetting.includes('白色礼服') ? '白色礼服' : '黑色校服';
        }
      }
      return input.category === 'narrative' ? {
        narrativeEvents: [{ summary: '服装特征与身份相连',
          participants: [{ name: '小明', role: '展示身份', evidence: [quote(text)] }], evidence: [quote(text)] }]
      } : { entities };
    }),
    runMergeTurn: async (input) => {
      if (input.forms) {
        calls.narrative++;
        return { assessments: input.forms.map((form) => ({ formId: form.formId, status: 'assessed', level: 'important',
          reason: '服装特征提供可核对的身份线索。', tags: ['身份／关系揭示'], focus: '校服袖口银线应清楚、连续。',
          evidenceIds: form.evidenceIds.filter((id) => input.evidence.some((item) => item.evidenceId === id)) })),
        links: [], requestedSceneIds: [] };
      }
      if (input.phase === 'association_coverage') {
        const answer = coverageAnswerFixture(input);
        const hat = input.directory.find(item => item.name === '黑帽男子');
        const name = input.directory.find(item => item.name === '小明');
        if (hat && name) answer.results[0].associations.push({ leftCandidateId: hat.candidateId,
          rightCandidateId: name.candidateId, clueIds: [], reason: '需要核对袖口银线与人物身份' });
        return answer;
      }
      calls.merge++;
      return resolutionAnswerFixture(input, input => {
      const groups = new Map();
      for (const candidate of input.candidates) {
        const group = groups.get(candidate.proposedName) ?? [];
        group.push(candidate); groups.set(candidate.proposedName, group);
      }
      return { operations: [...groups.values()].map((candidates) => {
        const representative = candidates[0];
        const old = representative.entity.name === '老王';
        const uncertain = ambiguous && representative.entity.name === '黑帽男子';
        const identity = input.candidates.find((item) => item.entity.name === (uncertain ? '小明' : representative.entity.name));
        return { type: 'group', category: representative.category, candidateIds: candidates.map((item) => item.candidateId),
          referenceCandidateId: representative.candidateId, identityCandidateId: identity.candidateId,
          entityId: old ? season.assets[0].entityId : '', visualId: old ? season.assets[0].visualId : '',
          visualVersion: old ? 1 : 0, decision: uncertain ? 'pending' : old ? 'reuse' : 'new', reviewReasons: uncertain ? ['identity'] : [],
          inputFingerprint: input.inputFingerprint, rulesFingerprint: input.rulesFingerprint };
      }), ...(ambiguous && input.candidates.some(item => item.entity.name === '黑帽男子')
        ? { status: 'source_insufficient', reason: '袖口银线相同，但原文未确认黑帽男子就是小明。' } : {}) };
      });
    }
  });
  const created = await supervisor.createProject({ displayName: '工作台内部完整样例',
    screenplay: { filename: '工作台核对.txt', buffer: Buffer.from(ambiguous ? WORKBENCH_SOURCE
      .replace('小明再穿黑色校服，银线成为通关凭证。', '黑帽男子穿黑色校服，银线与小明袖口相同。') : WORKBENCH_SOURCE) } });
  await workspace.configureSeriesAssets(created.projectId, { enabled: true, seriesId: series.seriesId, seasonNumber: 2 });
  await supervisor.start({ projectId: created.projectId });
  await supervisor.runScheduler({ projectId: created.projectId, operationId: 'fixture-schedule' });
  const project = await workspace.getProject(created.projectId);
  return { root, workspace, supervisor, project, library, calls };
}
