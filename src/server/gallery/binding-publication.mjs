import { createHash, randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { moveFileNoReplace } from './exclusive-move.mjs';
import { fail } from './errors.mjs';
import { normalizeBindingState, projectGalleryReceipts, writeBindingState } from './lifecycle-state.mjs';
import { readSafeJson, ensureSafeDirectory } from './path-safety.mjs';
import { fileIdentity, sameFileIdentity } from './publication-identity.mjs';
import { syncGalleryDirectory, writeJsonAtomic, writeJsonImmutable } from './persistence.mjs';
import { planBindingCurrent } from './binding-current-plan.mjs';

const hash = (value) => createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex');
const journalPath = (paths) => join(paths.root, 'binding-publication.v1.json');
const conflict = () => fail('GALLERY_BINDING_RECOVERY_REQUIRED', '图片绑定提交状态发生变化，请保留任务记录后重试', { status: 409 });

export async function recoverBindingPublication({ projectRoot, paths, beforeWrite, maybeFault = async () => {} }) {
  const path = journalPath(paths);
  let info;
  try { info = await lstat(path, { bigint: true }); }
  catch (error) { if (error?.code === 'ENOENT') return false; throw error; }
  if (!info.isFile() || info.isSymbolicLink()) conflict();
  const captured = fileIdentity(info);
  const journal = await readSafeJson(projectRoot, path, { optional: true });
  if (!journal || journal.version !== 1 || journal.kind !== 'gallery-binding-publication'
    || !/^[a-f0-9]{32}$/.test(journal.operationId)
    || !journal.before || !journal.next
    || hash(journal.before) !== journal.beforeHash || hash(journal.next) !== journal.nextHash
    || !journal.next.current?.currentByGroup || !Array.isArray(journal.next.bindings?.bindings)) conflict();
  if (!sameFileIdentity(captured, fileIdentity(await lstat(path, { bigint: true })))) conflict();
  for (const [key, target] of [['bindings', paths.bindings], ['current', paths.current]]) {
    const existing = await readSafeJson(projectRoot, target, { optional: true });
    if (![hash(journal.before[key]), hash(journal.next[key])].includes(hash(existing))) conflict();
  }
  await writeBindingState(projectRoot, paths, journal.next.bindings, { beforeWrite });
  await maybeFault('after_binding_state_commit');
  await writeJsonAtomic(projectRoot, paths.current, journal.next.current, { beforeWrite });
  await maybeFault('after_binding_current_commit');
  const history = join(paths.root, 'binding-history');
  await ensureSafeDirectory(projectRoot, history, { beforeCreate: beforeWrite });
  if (!sameFileIdentity(captured, fileIdentity(await lstat(path, { bigint: true })))
    || hash(await readSafeJson(projectRoot, path)) !== hash(journal)) conflict();
  await beforeWrite?.();
  await moveFileNoReplace(path, join(history, `${journal.operationId}.json`), { root: projectRoot, expectedIdentity: captured });
  await syncGalleryDirectory(history);
  await syncGalleryDirectory(paths.root);
  return true;
}

// All output files are complete before recording an intent. The two mutable
// projections then advance under one durable intent; receipts/blobs never move.
// A crash before the intent leaves only an unreferenced private copy. A crash
// after it is completed before any index can expose half a binding change.
export async function commitGalleryBindings({ context, receipts, bindings, beforeWrite,
  maybeFault = async () => {}, repairOnly = false }) {
  const { projectRoot, paths } = context;
  await recoverBindingPublication({ projectRoot, paths, beforeWrite, maybeFault });
  const before = { bindings: await readSafeJson(projectRoot, paths.bindings, { optional: true }),
    current: await readSafeJson(projectRoot, paths.current, { optional: true }) };
  const normalized = normalizeBindingState(bindings);
  const plan = await planBindingCurrent({ projectRoot,
    receipts: projectGalleryReceipts(receipts, { ...context.lifecycle, bindings: normalized }),
    saved: before.current, nowIso: normalized.updatedAt ?? new Date().toISOString(), beforeWrite, maybeFault });
  if (repairOnly && !plan.needsRepair) return normalized;
  const next = { bindings: normalized, current: plan.current };
  const journal = { version: 1, kind: 'gallery-binding-publication', operationId: randomUUID().replaceAll('-', ''),
    before, next, beforeHash: hash(before), nextHash: hash(next), prepared: plan.prepared };
  await beforeWrite?.();
  for (const [key, target] of [['bindings', paths.bindings], ['current', paths.current]]) {
    if (hash(await readSafeJson(projectRoot, target, { optional: true })) !== hash(before[key])) conflict();
  }
  if (!await writeJsonImmutable(projectRoot, journalPath(paths), journal, { beforeWrite })) conflict();
  await maybeFault('after_binding_intent_commit');
  await recoverBindingPublication({ projectRoot, paths, beforeWrite, maybeFault });
  return normalized;
}
