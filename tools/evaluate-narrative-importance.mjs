// Explicitly invoked live-model acceptance; never part of the offline test suite.
import { Codex } from '@openai/codex-sdk';
import Ajv2020 from 'ajv/dist/2020.js';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { prepareScreenplaySource } from '../src/server/screenplay-pipeline/source-document.mjs';
import { canonicalCandidates, canonicalNarrativeEvents } from '../src/server/screenplay-pipeline/episode-category-turn.mjs';
import { episodeCandidateOutputSchema, episodeCandidateContext, jsonSha256 } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';
import { runParallelAssetMatching } from '../src/server/screenplay-pipeline/parallel-asset-matching.mjs';
import { runProjectNarrative } from '../src/server/screenplay-pipeline/narrative-project.mjs';
import { NARRATIVE_RULE_VERSION } from '../src/server/screenplay-pipeline/narrative-assessment.mjs';
import { canonicalEpisodeNarrative } from '../src/server/screenplay-pipeline/episode-narrative.mjs';
import { readScreenplayAgentPrompt } from '../src/server/screenplay-pipeline/agent-prompt-resource.mjs';
import { fileURLToPath } from 'node:url';
import { writeJsonFileAtomic } from '../src/server/storage/atomic-json-file.mjs';

if (!process.argv.includes('--live')) throw new Error('真实模型验收需要显式 --live，使用当前 Codex 登录。');
const root = resolve(process.env.NARRATIVE_EVAL_ROOT ?? `.local/narrative-live-${Date.now()}`);
await mkdir(root, { recursive: true });
const script = await readFile(new URL('../tests/fixtures/narrative-acceptance.txt', import.meta.url), 'utf8');
const { document } = await prepareScreenplaySource({ projectId: 'narrative-acceptance', filename: '验收剧本.txt',
  buffer: Buffer.from(script), extractDocxText: async () => '', createdAt: new Date().toISOString() });
await writeFile(join(root, 'source.json'), JSON.stringify(document, null, 2));
const codex = new Codex({ ...(process.env.CODEX_EXEC_PATH ? { codexPathOverride: process.env.CODEX_EXEC_PATH } : {}) });
const calls = await readFile(join(root, 'model-calls.json'), 'utf8').then(JSON.parse).catch((error) => {
  if (error.code === 'ENOENT') return []; throw error;
});
let saveCalls = Promise.resolve();
let callNumber = calls.length;
const split = process.argv.includes('--split');
// A presentation-label correction does not invalidate a model receipt bound to
// the same original text, byte spans, evidence IDs, semantic inputs and rules.
const semanticCallHash = (input) => jsonSha256({ ...input, ...(Array.isArray(input.evidence) ? {
  evidence: input.evidence.map(({ location: _location, ...quote }) => quote),
} : {}) });
async function runTurn(input) {
  const cached = calls.find((call) => semanticCallHash(call.input) === semanticCallHash(input));
  if (cached) { console.log(`复用已保存模型结果：${cached.threadId}`); return cached.output; }
  const { prompt, outputSchema, ...payload } = input;
  const thread = codex.startThread({ workingDirectory: root, sandboxMode: 'read-only',
    skipGitRepoCheck: true, approvalPolicy: 'never', webSearchMode: 'disabled', modelReasoningEffort: 'medium',
    ...(process.env.NARRATIVE_EVAL_MODEL ? { model: process.env.NARRATIVE_EVAL_MODEL } : {}) });
  const startedAt = new Date().toISOString();
  console.log(`模型调用 ${++callNumber}：${payload.category ?? payload.entityId ?? '归并'}`);
  const result = await thread.run(`${prompt}\n本任务只输出 JSON，不使用任何工具。\n资料：\n${JSON.stringify(payload)}`,
    { outputSchema, signal: AbortSignal.timeout(Number(process.env.NARRATIVE_EVAL_TIMEOUT_MS ?? 300000)) });
  if (result.items.some((item) => ['command_execution', 'mcp_tool_call', 'web_search', 'file_change'].includes(item.type))) {
    throw new Error('验收模型调用了工具');
  }
  const output = JSON.parse(result.finalResponse);
  const valid = new Ajv2020({ strict: false }).compile(outputSchema);
  if (!valid(output)) throw new Error(JSON.stringify(valid.errors));
  calls.push({ threadId: thread.id, startedAt, finishedAt: new Date().toISOString(), usage: result.usage, input, output });
  saveCalls = saveCalls.then(() => writeJsonFileAtomic(join(root, 'model-calls.json'), calls));
  await saveCalls;
  return output;
}
const candidateResults = [];
for (const episode of document.episodes) {
  if (split) {
    const categories = ['props', 'narrative'];
    const outputs = await Promise.all(categories.map(async (category) => {
      const prompt = await readScreenplayAgentPrompt({
        sharedAssetsRoot: fileURLToPath(new URL('../engine/assets', import.meta.url)), task: 'candidate', category });
      return runTurn({ category, episodeIndex: episode.episodeIndex, sourceFingerprint: document.sourceFingerprint,
        episode: episodeCandidateContext({ episode, normalizedText: document.normalizedText }),
        outputSchema: episodeCandidateOutputSchema({ episodeIndex: episode.episodeIndex, category,
          sourceFingerprint: document.sourceFingerprint, version: 8 }),
        prompt: prompt + (category === 'props'
          ? '\n本次只提取资产，不提取剧情事件，不评估全季重要性。保留明确可见、有独立指称或实际行动作用的普通候选，避免过早排除。occurrenceFacts 保留每次实际出场，evidence 另存关键依据。' : '') });
    }));
    candidateResults.push({ episodeIndex: episode.episodeIndex,
      candidates: canonicalCandidates({ output: outputs[0], category: 'props', episode, document }),
      checkpoints: [{ category: 'props' }, { category: 'narrative',
        narrativeEvents: canonicalEpisodeNarrative({ output: outputs[1], episode, document }) }] });
    continue;
  }
  const category = 'props';
  const output = await runTurn({ category, episodeIndex: episode.episodeIndex, sourceFingerprint: document.sourceFingerprint,
    episode: episodeCandidateContext({ episode, normalizedText: document.normalizedText }),
    outputSchema: episodeCandidateOutputSchema({ episodeIndex: episode.episodeIndex, category, sourceFingerprint: document.sourceFingerprint, version: 6 }),
    prompt: '提取本集可见道具的实体与视觉形态。普通物件也保留；仅提及或声音不产生视觉形态。别名需逐字原文证据。scriptSetting 和 evidence.text 逐字摘录，引用须能在指定场景唯一定位。同步记录改变行动、目标、信息或关系的剧情事件，保留铺垫、揭露、结果和情感关键点，尤其无新增资产、未再提到道具名称的结果。participants.entityIndex 是本次 entities 的一基索引，无参与道具的结果可为空。每个事件有原文证据。只依据本次剧本。' });
  candidateResults.push({ episodeIndex: episode.episodeIndex,
    candidates: canonicalCandidates({ output, category, episode, document }),
    checkpoints: [{ narrativeEvents: canonicalNarrativeEvents({ output, category, episode, document }) }] });
}
await writeFile(join(root, 'candidates.json'), JSON.stringify(candidateResults, null, 2));
if (process.argv.includes('--extract-only')) {
  const summary = { scope: split ? 'split-props-and-narrative-extraction-only' : 'legacy-props-extraction-only',
    root, modelCallCount: calls.length, episodes: candidateResults.map((result) => ({
      episodeIndex: result.episodeIndex,
      assets: result.candidates.map((candidate) => ({ name: candidate.proposedName,
        occurrences: candidate.occurrenceFacts.length, keyEvidence: candidate.keyEvidence?.length ?? null })),
      narrativeEvents: result.checkpoints.flatMap((checkpoint) => checkpoint.narrativeEvents ?? []).length
    })) };
  await writeJsonFileAtomic(join(root, 'extraction-results.json'), summary);
  console.log(JSON.stringify(summary, null, 2));
  process.exit(0);
}
const invocation = { sourceFingerprint: document.sourceFingerprint, inputFingerprint: jsonSha256(candidateResults),
  rules: { fingerprint: jsonSha256('narrative-acceptance') }, episodeCandidateResults: candidateResults };
const matching = await runParallelAssetMatching({ invocation, document, control: {}, runTurn });
await writeFile(join(root, 'matching.json'), JSON.stringify(matching, null, 2));
const catalog = await runProjectNarrative({ projectRoot: root, document, candidateResults, operations: matching.operations, runTurn });
const candidates = candidateResults.flatMap((item) => item.candidates);
const rows = Object.values(catalog.assets).map((asset) => ({ name: candidates.find((item) => asset.candidateIds.includes(item.candidateId))?.proposedName,
  appearanceEpisodeCount: new Set(candidates.filter((item) => asset.candidateIds.includes(item.candidateId)).map((item) => item.episodeIndex)).size,
  ...asset.importance, evidence: catalog.evidence.filter((quote) => asset.evidenceIds.includes(quote.evidenceId)) }));
const selected = (name) => rows.filter((row) => row.name?.includes(name) && (name !== '铜牌' || !row.name.includes('盒')));
const allRated = (name, level) => selected(name).length > 0 && selected(name).every((row) => row.level === level && row.status === 'assessed');
const unnamedConsequences = new Set(catalog.events.filter((event) => event.entityIds.length === 0
  && (event.possibleEntityIds ?? []).length === 0
  && event.episodeIndex === 2).map((event) => event.eventId));
const checks = {
  oneEpisodeClimaxKey: allRated('铁钥匙', 'core') && selected('铁钥匙').every((row) => row.appearanceEpisodeCount === 1),
  crossEpisodeIdentityToken: allRated('铜牌', 'core') && selected('铜牌').some((row) => [1, 2].every((episode) => row.evidence.some((quote) => quote.episodeIndex === episode))),
  emotionalPayoff: allRated('红绳木珠', 'core'),
  backgroundIsMinor: allRated('竹扫帚', 'minor'),
  ordinaryContainerStaysGeneral: allRated('盒', 'general'),
  mentionOnlyHasNoVisual: !candidates.some((candidate) => candidate.proposedName.includes('倚天剑')),
  unnamedConsequenceLinked: catalog.links.some((link) => unnamedConsequences.has(link.toEventId)),
};
await writeFile(join(root, 'acceptance-results.json'), JSON.stringify({ ruleVersion: NARRATIVE_RULE_VERSION, sourceFingerprint: document.sourceFingerprint,
  completedAt: new Date().toISOString(), modelCallCount: calls.length, rows, checks, links: catalog.links, failures: catalog.failures }, null, 2));
console.log(JSON.stringify({ root, rows: rows.map(({ name, level, status }) => ({ name, level, status })), checks, failures: catalog.failures }, null, 2));
if (catalog.failures.length || Object.values(checks).some((value) => !value)) process.exitCode = 1;
