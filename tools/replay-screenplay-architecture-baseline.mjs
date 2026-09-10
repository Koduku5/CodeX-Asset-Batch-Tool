import { readFile, readdir, mkdir, writeFile, lstat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, relative, join, dirname, isAbsolute, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readScreenplayPipelineState } from '../src/server/screenplay-pipeline/state-store.mjs';
import { readEpisodeCandidateResults } from '../src/server/screenplay-pipeline/episode-candidate-store.mjs';
import { MergePartitionStore } from '../src/server/screenplay-pipeline/first-merge-partition-store.mjs';
import { compareFrozenCandidateEncoders } from './screenplay-analysis-report.mjs';
import { buildAssociationDirectory, coveragePages } from '../src/server/screenplay-pipeline/resolution-plan.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const inside = (root, path) => {
  const part = relative(root, path);
  return part === '' || !part.startsWith('..') && !isAbsolute(part);
};

// Copies historical evidence before exercising current readers. This tool has
// no model port, no project registration, and no writes to the source project.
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
  const results = await readEpisodeCandidateResults(destination, document);
  const partitions = await new MergePartitionStore(destination).readCommittedChain();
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
    checks: { currentReaderAcceptsHistoricalReceipts: true, committedPartitions: partitions.length,
      candidateCount: candidates.length, eventCount: events.length, sourceClueCount: index.clues.length,
      completeCandidateAndEventAndSourceCoverage: true, modelCalls: 0 },
    comparison: compareFrozenCandidateEncoders(results, { label: projectId, provenance: 'copied_real_historical_candidate_receipts' }),
    limitation: 'Offline consumption and compilation only. Historical decisions keep their original protocol and are not certified under the new coverage protocol. No new semantic verdict, end-to-end timing, or long-project quality claim.' };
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
