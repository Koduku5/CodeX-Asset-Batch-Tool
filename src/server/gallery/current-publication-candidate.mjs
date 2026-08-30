import { lstat, open, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { assertExpectedCurrentPng } from './current-publication-images.mjs';
import { fail } from './errors.mjs';
import { syncGalleryDirectory } from './persistence.mjs';
import { fileIdentity, sameFileIdentity } from './publication-identity.mjs';
import { assertSafePath } from './path-safety.mjs';

export const prepareCurrentPublicationCandidate = async ({
  projectRoot,
  candidatePath,
  blobPath,
  expectedSnapshot,
  maybeFault
}) => {
  let handle;
  try {
    handle = await open(candidatePath, 'wx+');
    await handle.writeFile(await readFile(blobPath));
    await handle.sync();
    const handleIdentity = fileIdentity(await handle.stat({ bigint: true }));
    await syncGalleryDirectory(dirname(candidatePath));
    await maybeFault('after_current_candidate_namespace_create_before_identity_journal', {
      candidatePath
    });
    await assertSafePath(projectRoot, candidatePath, { type: 'file' });
    const candidateInfo = await lstat(candidatePath, { bigint: true });
    if (!candidateInfo.isFile() || candidateInfo.isSymbolicLink()
      || !sameFileIdentity(handleIdentity, fileIdentity(candidateInfo))) {
      fail('GALLERY_CURRENT_OUTPUT_CONFLICT', '输出主图发布候选已由其他写入者替换', {
        status: 409
      });
    }
    const prepared = await assertExpectedCurrentPng(
      projectRoot, candidatePath, expectedSnapshot, '输出主图发布候选'
    );
    if (!sameFileIdentity(handleIdentity, prepared.identity)) {
      fail('GALLERY_CURRENT_OUTPUT_CONFLICT', '输出主图发布候选身份在验证期间发生变化', {
        status: 409
      });
    }
    return prepared;
  } finally {
    await handle?.close().catch(() => {});
  }
};
