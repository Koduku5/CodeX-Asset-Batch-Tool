import fs from 'node:fs/promises';
import path from 'node:path';
import { canonicalSha256 } from './pipeline_runtime.mjs';
import { publishJsonExclusive } from './pipeline-runtime/lock-protocol.mjs';
import { frozenCandidateSnapshotPath, makeFrozenCandidateFingerprint } from './image_queue_candidate_snapshot.mjs';
import { projectOwnerPath } from './project-storage-layout.mjs';

const MAX_BYTES = 128 * 1024 * 1024;
const targetPath = ({ builtinGenerationRoot, runId }) => frozenCandidateSnapshotPath(builtinGenerationRoot, runId)
  .replace(/\.v1\.json$/u, '.production.v1.json');
const fail = (message) => { throw Object.assign(new Error(message), { code: 'FROZEN_PRODUCTION_INPUT_INVALID' }); };
const validate = (value) => {
  const { sha256, ...payload } = value ?? {};
  if (payload.version !== 1 || !payload.request || !payload.source || !Array.isArray(payload.items)
    || !Array.isArray(payload.source.recordsBySheet) || !Array.isArray(payload.candidates)
    || payload.candidateFingerprint !== makeFrozenCandidateFingerprint(payload.candidates)
    || sha256 !== canonicalSha256(payload)) fail('冻结生产输入校验失败');
  return payload;
};

export async function readFrozenProductionInputs(input) {
  const target = targetPath(input);
  const info = await fs.lstat(target).catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
  if (!info) return null; // Pre-existing runs without a production snapshot retain the strict live-source checks.
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > MAX_BYTES) fail('冻结生产输入不是有界普通文件');
  const value = validate(JSON.parse(await fs.readFile(target, 'utf8')));
  if (value.request.runId !== input.runId) fail('冻结生产输入不属于当前批次');
  return value;
}

export async function createOrReadFrozenProductionInputs({ builtinGenerationRoot, request, source, items, candidates }) {
  const input = { builtinGenerationRoot, runId: request.runId };
  const existing = await readFrozenProductionInputs(input);
  if (existing) {
    if (canonicalSha256(existing.request) !== canonicalSha256(request)) fail('同一批次的冻结生产输入已绑定其他配置');
    return existing;
  }
  const payload = { version: 1, request: structuredClone(request),
    source: { ...structuredClone(source), recordsBySheet: [...source.recordsBySheet] },
    items: structuredClone(items), candidates: structuredClone(candidates),
    candidateFingerprint: makeFrozenCandidateFingerprint(candidates) };
  const envelope = { ...payload, sha256: canonicalSha256(payload) };
  validate(envelope);
  if (Buffer.byteLength(JSON.stringify(envelope), 'utf8') > MAX_BYTES) fail('冻结生产输入超过 128 MiB');
  const target = targetPath(input);
  await fs.mkdir(path.dirname(target), { recursive: true });
  if (!(await fs.lstat(path.dirname(target))).isDirectory()
    || (await fs.lstat(path.dirname(target))).isSymbolicLink()) fail('冻结生产输入目录无效');
  try { await publishJsonExclusive(target, envelope); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const saved = await readFrozenProductionInputs(input);
  if (canonicalSha256(saved) !== canonicalSha256(payload)) fail('同一批次的冻结生产输入已经变化');
  return saved;
}

export const frozenProductionSource = (snapshot) => ({ ...structuredClone(snapshot.source),
  recordsBySheet: new Map(snapshot.source.recordsBySheet) });

export async function frozenProductionRunIsActive({ skillRoot, snapshot }) {
  const target = path.join(projectOwnerPath(skillRoot, 'promptStudio'), 'builtin-generation-run.v1.json');
  const info = await fs.lstat(target).catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
  if (!info) return false;
  if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024) fail('内置批次运行状态无效');
  const run = JSON.parse(await fs.readFile(target, 'utf8'));
  if (run.version !== 4 || !Number.isSafeInteger(run.controlRevision)
    || run.desiredState !== 'running'
    || !['preparing', 'classifying', 'queue-ready', 'dispatching', 'generating', 'recovering', 'recovering-output'].includes(run.phase)
    || run.presetConfirmedAt !== snapshot.request.batchConfirmedAt) return false;
  return true;
}

// A frozen file alone is not permission to restart an obsolete batch. A new
// durable run may, however, explicitly reuse the same confirmed locked batch;
// the queue/snapshot fingerprints below remain the immutable authority.
export async function activeFrozenProductionMatchesQueue({ skillRoot, builtinGenerationRoot, queue }) {
  const ref = queue.candidateSnapshot;
  if (!ref?.runId) return false;
  const snapshot = await readFrozenProductionInputs({ builtinGenerationRoot, runId: ref.runId });
  if (!snapshot || !await frozenProductionRunIsActive({ skillRoot, snapshot })) return false;
  if (ref.candidateFingerprint !== snapshot.candidateFingerprint
    || ref.batchFingerprint !== snapshot.request.batchFingerprint
    || queue.builtinPromptBatch?.confirmedAt !== snapshot.request.batchConfirmedAt
    || canonicalSha256(queue.builtinPromptBatch) !== snapshot.request.batchFingerprint
    || queue.eligibilityFingerprint !== (snapshot.source.eligibilityFingerprint ?? `formal:${snapshot.source.sha256}`)
    || canonicalSha256(queue.assetRegistration ?? null) !== canonicalSha256(snapshot.source.assetRegistration ?? null)) fail('运行队列不属于已冻结的生产输入');
  const items = new Map(snapshot.items.map((item) => [item.key, item]));
  for (const item of queue.items) {
    const fixed = items.get(item.key);
    if (!fixed || fixed.assetFingerprint !== item.assetFingerprint
      || fixed.assetInputFingerprint !== item.assetInputFingerprint) fail('运行队列的资产输入已偏离冻结快照');
  }
  return true;
}
