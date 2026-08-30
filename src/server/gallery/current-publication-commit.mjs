import { assertExpectedCurrentPng } from './current-publication-images.mjs';
import { fail } from './errors.mjs';
import { writeJsonAtomic } from './persistence.mjs';
import { sameFileIdentity } from './publication-identity.mjs';
import { projectPath } from './path-safety.mjs';

export const assertCurrentPublicationOutputOwned = async ({
  projectRoot,
  journal,
  label
}) => {
  const target = projectPath(projectRoot, journal.targetPath).absolute;
  const published = await assertExpectedCurrentPng(
    projectRoot, target, journal.next.snapshot, label
  );
  if (!sameFileIdentity(published.identity, journal.publishedIdentity)) {
    fail('GALLERY_CURRENT_OUTPUT_CONFLICT', '已发布输出主图身份在 current 提交期间发生变化', {
      status: 409
    });
  }
  return published;
};

export const persistCurrentPublicationPointer = async ({
  projectRoot,
  paths,
  journal,
  committedCurrentState,
  beforeWrite,
  maybeFault,
  writeJournal
}) => {
  const verify = (label) => assertCurrentPublicationOutputOwned({
    projectRoot,
    journal,
    label
  });
  await verify('current 提交前输出主图');
  let nextJournal = {
    ...journal,
    phase: 'current_persisting',
    currentState: committedCurrentState
  };
  await writeJournal(nextJournal);
  await verify('current 提交日志后的输出主图');
  await maybeFault('after_output_publish');
  await verify('current 提交故障边界后的输出主图');
  await maybeFault('before_current_persist');
  await verify('current 指针写入前输出主图');
  await writeJsonAtomic(projectRoot, paths.current, committedCurrentState, { beforeWrite });
  await maybeFault('after_current_pointer_persist_before_phase_journal');
  await verify('current 指针写入后输出主图');
  nextJournal = { ...nextJournal, phase: 'current_persisted' };
  await writeJournal(nextJournal);
  await verify('current 提交阶段登记后的输出主图');
  await maybeFault('after_current_persist');
  await verify('current 提交完成后的输出主图');
  return nextJournal;
};
