import { readFile, readdir, mkdir, writeFile, lstat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, relative, join, dirname, isAbsolute, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { readScreenplayPipelineState } from '../src/server/screenplay-pipeline/state-store.mjs';
import { compareFrozenCandidateEncoders } from './screenplay-analysis-report.mjs';
import { buildAssociationDirectory, coveragePages } from '../src/server/screenplay-pipeline/resolution-plan.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const inside = (root, path) => {
  const part = relative(root, path);
  return part === '' || !part.startsWith('..') && !isAbsolute(part);
};

// An offline archive boundary, deliberately independent of the current candidate
// reader. Preserve original v11/v12 receipts; never migrate or publish them.
export function verifyArchivedReceiptSources(result, document, episodeIndex) {
  const episode = document.episodes.find(item => item.episodeIndex === episodeIndex);
  const reject = () => { throw new Error(`Archived episode ${episodeIndex} receipt or source binding is invalid`); };
  const categories = { people: ['characters', 'extras'], scene_props: ['scenes', 'props'], creatures: ['creatures'], narrative: [] };
  if (!episode || result?.status !== 'succeeded' || result.episodeIndex !== episodeIndex
    || result.sourceFingerprint !== document.sourceFingerprint || !isDeepStrictEqual(result.episode, episode)
    || !Array.isArray(result.candidates) || !Array.isArray(result.checkpoints)
    || result.checkpoints.length !== 4) reject();
  const bytes = Buffer.from(document.normalizedText, 'utf8');
  const slice = span => new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(span.startByte, span.endByte));
  let quoteCount = 0;
  const visit = value => {
    if (!value || typeof value !== 'object') return;
    if (Object.hasOwn(value, 'sourceSpan') || Object.hasOwn(value, 'sceneIndex')) {
      const span = value.sourceSpan, scene = episode.scenes.find(item => item.sceneIndex === value.sceneIndex);
      if (!span || !Number.isSafeInteger(span.startByte) || !Number.isSafeInteger(span.endByte)
        || !scene || span.startByte < scene.sourceSpan.startByte || span.endByte > scene.sourceSpan.endByte
        || span.startByte >= span.endByte || typeof value.text !== 'string' || slice(span) !== value.text) reject();
      quoteCount += 1;
    } else for (const [key, child] of Object.entries(value)) {
      if (['evidence', 'occurrenceFacts', 'keyEvidence', 'scriptSettingEvidence'].includes(key)
        && (!Array.isArray(child) || child.some(quote => !quote || typeof quote !== 'object'
          || !Object.hasOwn(quote, 'sourceSpan')))) reject();
      visit(child);
    }
  };
  const ids = new Set();
  for (const candidate of result.candidates) {
    if (!candidate?.candidateId || ids.has(candidate.candidateId)
      || !Object.values(categories).flat().includes(candidate.category)
      || candidate.sourceFingerprint !== document.sourceFingerprint || candidate.episodeIndex !== episodeIndex
      || !Array.isArray(candidate.occurrenceFacts) || !candidate.occurrenceFacts.length
      || !Array.isArray(candidate.keyEvidence) || !Array.isArray(candidate.scriptSettingEvidence)) reject();
    ids.add(candidate.candidateId); visit(candidate);
  }
  for (const [offset, category] of Object.keys(categories).entries()) {
    const checkpoint = result.checkpoints[offset];
    const inputFingerprint = createHash('sha256').update('ka-episode-candidate-input-v1\0').update(JSON.stringify({
      sourceFingerprint: document.sourceFingerprint, episodeIndex, category,
      episode: { ...episode, text: slice(episode.sourceSpan) }
    })).digest('hex');
    if (checkpoint?.category !== category || checkpoint.status !== 'succeeded'
      || checkpoint.operationId !== result.operationId || checkpoint.sourceFingerprint !== document.sourceFingerprint
      || checkpoint.candidateCount !== result.candidates.filter(candidate => categories[category].includes(candidate.category)).length
      || !new RegExp(`^https://ka\\.local/schemas/${category === 'narrative' ? 'episode-narrative' : 'episode-visual-form-candidates'}/${category}/v(?:11|12)$`, 'u').test(checkpoint.schemaId ?? '')
      || !/^[a-f0-9]{64}$/u.test(checkpoint.schemaSha256 ?? '') || checkpoint.inputFingerprint !== inputFingerprint) reject();
    if (category === 'narrative') {
      if (!Array.isArray(checkpoint.narrativeEvents)) reject();
      for (const event of checkpoint.narrativeEvents) {
        if (event.sourceFingerprint !== document.sourceFingerprint || event.episodeIndex !== episodeIndex
          || !Array.isArray(event.evidence) || !event.evidence.length || !Array.isArray(event.participants)
          || event.participants.some(participant => !Array.isArray(participant?.evidence) || !participant.evidence.length)) reject();
      }
      visit(checkpoint.narrativeEvents);
    }
  }
  return { quoteCount, schemaIds: result.checkpoints.map(checkpoint => checkpoint.schemaId) };
}

// No model port, project registration, candidate publication, or source writes.
export async function replayArchitectureBaseline({ sourceProject, output, projectId = basename(sourceProject) }) {
  sourceProject = resolve(sourceProject); output = resolve(output);
  if (inside(sourceProject, output) || inside(output, sourceProject)) throw new Error('Evidence output must be separate from the original project');
  const destination = join(output, 'project');
  await mkdir(output, { recursive: true });
  await mkdir(destination); // A saved replay is immutable: choose a new output for a new run.
  const files = [];
  const copy = async path => {
    const metadata = await lstat(path);
    if (metadata.isSymbolicLink()) throw new Error('Evidence snapshots must not follow links');
    if (metadata.isDirectory()) {
      for (const entry of (await readdir(path)).sort()) await copy(join(path, entry));
      return;
    }
    if (!metadata.isFile()) throw new Error('Unsupported evidence file');
    const part = relative(sourceProject, path), target = join(destination, part), content = await readFile(path);
    if (!inside(destination, target)) throw new Error('Invalid evidence path');
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, { flag: 'wx' });
    files.push({ path: part.replaceAll('\\', '/'), bytes: content.length, sha256: hash(content) });
  };
  await copy(join(sourceProject, 'cache', 'screenplay'));
  await copy(join(sourceProject, '.ka', 'project.json'));
  const { document } = await readScreenplayPipelineState(destination, projectId);
  const results = [], archivedReceipts = [];
  for (const episode of document.episodes) {
    const path = `cache/screenplay/身份消解/候选/第${String(episode.episodeIndex).padStart(4, '0')}集.json`;
    const raw = await readFile(join(destination, path));
    const result = JSON.parse(raw.toString('utf8'));
    archivedReceipts.push({ path, sha256: hash(raw), ...verifyArchivedReceiptSources(result, document, episode.episodeIndex) });
    results.push(result);
  }
  const candidates = results.flatMap(result => result.candidates);
  const events = results.flatMap(result => result.checkpoints.flatMap(checkpoint => checkpoint.narrativeEvents ?? []));
  const index = buildAssociationDirectory(candidates, {}, events);
  const pages = coveragePages(index);
  const focusIds = pages.flatMap(page => page.focus.map(focus => focus.candidateId));
  const eventIds = pages.flatMap(page => page.events.map(event => event.eventId));
  const materialIds = new Set(pages.flatMap(page => page.clues.map(clue => clue.clueId)));
  if (new Set(focusIds).size !== candidates.length || focusIds.length !== candidates.length
    || new Set(eventIds).size !== events.length || eventIds.length !== events.length
    || index.clues.some(clue => !materialIds.has(clue.clueId))) throw new Error('Replay lost a candidate, event, or source clue');
  for (const file of files) {
    if (hash(await readFile(join(sourceProject, file.path))) !== file.sha256
      || hash(await readFile(join(destination, file.path))) !== file.sha256) throw new Error('Evidence changed during replay');
  }
  const report = { projectId, sourceProject, replayProject: destination, createdAt: new Date().toISOString(),
    evidence: files, fileCount: files.length, originalAndCopyUnchanged: true,
    archivedReceipts,
    checks: { offlineOriginalReceiptsAndSourcesVerified: true, historicalSchemaValidation: 'not_performed',
      archivedPartitionFiles: files.filter(file => /^cache\/screenplay\/身份消解\/分区\/revisions\/[^/]+\.json$/u.test(file.path)).length,
      candidateCount: candidates.length, eventCount: events.length, sourceClueCount: index.clues.length,
      completeCandidateAndEventAndSourceCoverage: true, modelCalls: 0 },
    comparison: compareFrozenCandidateEncoders(results, { label: projectId, provenance: 'copied_real_historical_candidate_receipts' }),
    limitation: 'Offline original v11/v12 receipt inspection and current input compilation only. Source spans, input fingerprints, and unchanged file hashes are verified; original schema hashes are preserved but historical schemas and partition decisions are not revalidated. No runtime compatibility, protocol migration, new semantic verdict, end-to-end timing, or long-project quality claim.' };
  await writeFile(join(output, 'baseline-replay.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  await writeFile(join(output, 'frozen-candidates.json'), JSON.stringify(results) + '\n', { flag: 'wx' });
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = Object.fromEntries(Array.from({ length: (process.argv.length - 2) / 2 }, (_, i) => [process.argv[2 + i * 2], process.argv[3 + i * 2]]));
  if (!args['--source-project'] || !args['--output']) throw new Error('Usage: --source-project <historical project> --output <new evidence directory>');
  const report = await replayArchitectureBaseline({ sourceProject: args['--source-project'], output: args['--output'],
    ...(args['--project-id'] ? { projectId: args['--project-id'] } : {}) });
  console.log(JSON.stringify({ projectId: report.projectId, files: report.fileCount, checks: report.checks, comparison: report.comparison }));
}
