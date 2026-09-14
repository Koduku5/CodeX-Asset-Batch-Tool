import { writeFile, copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createSoftwareWorkspace } from '../../src/server/software-workspace.mjs';
import { createScreenplayPipelineSupervisor } from '../../src/server/screenplay-pipeline-supervisor.mjs';
import { installScreenplayAgentPromptFixtures } from './screenplay-agent-prompts.mjs';
import { protagonistFixture } from './directory-protagonists.mjs';
import { createHash } from 'node:crypto';
import { createScreenplayPipelineDeliveryService } from '../../src/server/screenplay-pipeline-delivery-service.mjs';

export async function createLinkedWorkbenchFixture(root) {
  const engineRoot = join(root, 'engine');
  await installScreenplayAgentPromptFixtures(engineRoot);
  await copyFile(new URL('../../engine/assets/剧本资产分析/制作说明.md', import.meta.url), join(engineRoot, 'assets/剧本资产分析/制作说明.md'));
  await writeFile(join(engineRoot, 'assets/catalog.json'), '{}');
  const workspace = createSoftwareWorkspace({ softwareRoot: join(root, 'software'), engineRoot });
  const calls = [];
  const capability = { model: 'linked-fixture', contractRevision: 'app-server-model-capability-v1',
    tokenizerFingerprint: 'e'.repeat(64), contextWindowTokens: 32768, outputReservationTokens: 1024 };
  const capabilityFingerprint = createHash('sha256').update('ka-world-model-capability-v1\0').update(JSON.stringify(capability)).digest('hex');
  const supervisor = createScreenplayPipelineSupervisor({ workspace, categoryPipelines: true, worldTargetModel: capability.model,
    resolveWorldModelCapability: async () => ({ ...capability, capabilityFingerprint }),
    measureWorldInvocation: async request => ({ model: request.model, capabilityFingerprint: request.capabilityFingerprint,
      certainty: 'upper_bound', inputTokensUpperBound: 2048 }),
    runWorldTurn: async input => {
      calls.push('world');
      await input.recordInvocationIdentity({ threadId: 'world', turnId: 'world-1', threadMode: 'new_thread' });
      return { status: 'completed', threadId: 'world', turnId: 'world-1', toolCalls: [], output: { genre: '古装', content: '大厅是会见来客的地方。' } };
    }, runEpisodeSession: async input => {
    calls.push(input.phase);
    if (input.phase === 'protagonists') return protagonistFixture(input);
    if (input.phase === 'review') return { results: [], review: { findings: [] },
      reviewIdentity: { threadId: `parent-${input.episodeIndex}`, turnId: 'check' }, parentError: null };
    const quote = { sceneIndex: input.episode.scenes[0].sceneIndex, text: '林安曾为守城校尉。林安穿蓝色长衫走入大厅。' };
    const results = [];
    for (const task of input.tasks.filter(task => task.execute)) {
      const entity = task.category === 'people' ? {
        name: '林安', revision: null, existingEntityId: input.directory?.entities[0]?.entityId ?? null,
        category: 'characters', subjectKind: 'individual', aliases: [], evidence: [quote],
        identityFacts: [{ statement: "曾为守城校尉", qualification: "", evidence: [quote], existingFactId: null }], relationships: [],
        visualForms: [{ proposedName: '蓝色长衫', existingVisualId: input.directory?.visuals[0]?.visualId ?? null,
          visualScope: { basis: 'observation', appliesTo: [quote], temporaryStates: [] },
          scriptSetting: quote.text, scriptSettingEvidence: [quote], visualDescription: '蓝色长衫', evidence: [quote], occurrenceFacts: [quote] }]
      } : task.category === 'scenes' ? {
        name: '大厅', revision: null, existingEntityId: input.directory?.entities[0]?.entityId ?? null,
        aliases: [], evidence: [quote],
        visualForms: [{ proposedName: '大厅【内景】', existingVisualId: input.directory?.visuals[0]?.visualId ?? null,
          visualScope: { basis: 'observation', appliesTo: [quote], temporaryStates: [] },
          scriptSetting: '', scriptSettingEvidence: [], visualDescription: '', evidence: [], occurrenceFacts: [quote] }]
      } : null;
      const output = { episodeIndex: input.episodeIndex, category: task.category, sourceFingerprint: input.sourceFingerprint,
        entities: entity ? [entity] : [] };
      const result = { category: task.category, output, toolCalls: [], threadId: `${task.category}-${input.episodeIndex}`, turnId: 'extract' };
      await input.onChildResult(result); results.push(result);
    }
    return { results, parentError: null };
  } });
  const { projectId } = await supervisor.createProject({ displayName: '逐集交付往返', screenplay: {
    filename: '交付样例.txt', buffer: Buffer.from('第1集\n1-1 日 内 大厅\n林安曾为守城校尉。林安穿蓝色长衫走入大厅。\n第2集\n2-1 日 内 大厅\n林安曾为守城校尉。林安穿蓝色长衫走入大厅。') } });
  await supervisor.start({ projectId });
  await supervisor.runScheduler({ projectId, operationId: 'linked-workbench' });
  await supervisor.startReview({ projectId });
  const delivery = createScreenplayPipelineDeliveryService({ workspace, supervisor,
    withWorkbookRepairAdmission: async () => { throw new Error('test must use reviewed publication'); },
    runProductionNoteTurn: async invocation => {
      calls.push('note');
      await invocation.recordInvocationIdentity({ threadId: 'notes', turnId: 'note-1' });
      return { output: { productionNotes: '蓝色长衫，按原文设计。' }, toolCalls: [] };
    } });
  return { workspace, supervisor, delivery, project: await workspace.getProject(projectId), calls };
}
