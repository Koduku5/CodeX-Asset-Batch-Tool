import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareScreenplaySource } from '../src/server/screenplay-pipeline/source-document.mjs';
import { writeInitialScreenplayPipelineState } from '../src/server/screenplay-pipeline/state-store.mjs';
import { replayArchitectureBaseline, verifyArchivedReceiptSources } from '../tools/replay-screenplay-architecture-baseline.mjs';

async function archive(version = 11) {
  const { document } = await prepareScreenplaySource({ projectId: 'archive', filename: '原文.txt',
    buffer: Buffer.from('第1集\n1-1 药铺\n顾医生打开药箱。\n'), extractDocxText: async () => '', createdAt: '2026-09-10T00:00:00.000Z' });
  const episode = document.episodes[0], text = '顾医生打开药箱。';
  const startByte = Buffer.byteLength(document.normalizedText.slice(0, document.normalizedText.indexOf(text)));
  const quote = { sceneIndex: 1, text, sourceSpan: { startByte, endByte: startByte + Buffer.byteLength(text) } };
  const sourceFingerprint = document.sourceFingerprint, operationId = 'archive-test';
  const candidate = { candidateId: 'CAND-EP0001-CHAR-0001', category: 'characters', episodeIndex: 1, sourceFingerprint, sourceOrder: 1,
    proposedName: '顾医生', scriptSetting: '', visualDescription: '', scriptSettingEvidence: [], keyEvidence: [], occurrenceFacts: [quote],
    entity: { localId: 'ENTITY-EP1-characters-1', name: '顾医生', aliases: [], evidence: [quote] } };
  const checkpoints = ['people', 'scene_props', 'creatures', 'narrative'].map(category => ({ category, status: 'succeeded', operationId,
    sourceFingerprint, candidateCount: category === 'people' ? 1 : 0,
    schemaId: `https://ka.local/schemas/${category === 'narrative' ? 'episode-narrative' : 'episode-visual-form-candidates'}/${category}/v${version}`,
    schemaSha256: '1'.repeat(64), // Authored archival metadata, deliberately not a current-schema assertion.
    inputFingerprint: createHash('sha256').update('ka-episode-candidate-input-v1\0').update(JSON.stringify({ sourceFingerprint,
      episodeIndex: 1, category, episode: { ...episode, text: document.normalizedText } })).digest('hex'),
    ...(category === 'narrative' ? { narrativeEvents: [{ eventId: 'NARRATIVE-EP1-narrative-1', episodeIndex: 1, sourceFingerprint,
      summary: '顾医生打开药箱。', evidence: [quote], participants: [{ name: '顾医生', role: '打开药箱', evidence: [quote] }] }] } : {}) }));
  return { document, result: { status: 'succeeded', operationId, episodeIndex: 1, sourceFingerprint, episode, candidates: [candidate], checkpoints } };
}

test('offline v11/v12 inspection preserves absent fields and checks nested source references', async () => {
  for (const version of [11, 12]) {
    const { document, result } = await archive(version), before = JSON.stringify(result);
    assert.equal(verifyArchivedReceiptSources(result, document, 1).quoteCount, 4);
    assert.equal(JSON.stringify(result), before);
    assert.equal(Object.hasOwn(result.candidates[0].entity, 'retrievalHints'), false);
    const bad = structuredClone(result);
    bad.checkpoints[3].narrativeEvents[0].participants[0].evidence[0].text = '无原文依据';
    assert.throws(() => verifyArchivedReceiptSources(bad, document, 1), /source binding is invalid/u);
  }
});

test('offline archive rejects missing groups, wrong ownership, and changed input hashes', async () => {
  const { document, result } = await archive();
  for (const mutate of [value => value.checkpoints.pop(), value => value.candidates[0].sourceFingerprint = '0'.repeat(64),
    value => value.checkpoints[0].inputFingerprint = '0'.repeat(64), value => value.checkpoints[0].candidateCount = 2,
    value => value.candidates[0].occurrenceFacts = [null], value => delete value.candidates[0].entity.evidence[0].sourceSpan]) {
    const bad = structuredClone(result); mutate(bad);
    assert.throws(() => verifyArchivedReceiptSources(bad, document, 1), /receipt or source binding is invalid/u);
  }
});

test('replay snapshots unchanged original bytes without certifying current runtime compatibility', async t => {
  const root = await mkdtemp(join(tmpdir(), 'screenplay-offline-archive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceProject = join(root, 'archive'), output = join(root, 'evidence');
  const { document, result } = await archive();
  await writeInitialScreenplayPipelineState(sourceProject, document);
  const candidateDir = join(sourceProject, 'cache/screenplay/身份消解/候选');
  await mkdir(candidateDir, { recursive: true }); await mkdir(join(sourceProject, '.ka'));
  await writeFile(join(sourceProject, '.ka/project.json'), '{}');
  const path = join(candidateDir, '第0001集.json'), raw = JSON.stringify(result, null, 2) + '\n';
  await writeFile(path, raw);
  const report = await replayArchitectureBaseline({ sourceProject, output });
  assert.equal(report.checks.offlineOriginalReceiptsAndSourcesVerified, true);
  assert.equal(Object.hasOwn(report.checks, 'currentReaderAcceptsHistoricalReceipts'), false);
  assert.equal(report.checks.historicalSchemaValidation, 'not_performed');
  assert.equal(report.checks.completeCandidateAndEventAndSourceCoverage, true);
  assert.equal(report.archivedReceipts[0].sha256, createHash('sha256').update(raw).digest('hex'));
  assert.equal(await readFile(path, 'utf8'), raw);
  assert.deepEqual(JSON.parse(await readFile(join(output, 'frozen-candidates.json'), 'utf8')), [result]);
  await assert.rejects(replayArchitectureBaseline({ sourceProject, output }), { code: 'EEXIST' });
  await assert.rejects(replayArchitectureBaseline({ sourceProject, output: join(sourceProject, 'inside') }), /must be separate/u);
});
