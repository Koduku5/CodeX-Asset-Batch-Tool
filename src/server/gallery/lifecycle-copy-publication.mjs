import { dirname } from 'node:path';

import { fail } from './errors.mjs';
import { moveFileNoReplace } from './exclusive-move.mjs';
import { syncGalleryDirectory } from './persistence.mjs';
import {
  sameFileAcrossPublicationRename,
  sameFileIdentity
} from './publication-identity.mjs';

export const installLifecycleCopyOutput = async ({
  state,
  candidate,
  output,
  captureOptionalPng,
  captureOwnedPng,
  persistState,
  lifecycleFault
}) => {
  if (state.phase !== 'detached' || state.publicationMode !== 'copy') return;
  const prepared = await captureOptionalPng(candidate.relative, state.next.snapshot);
  const installed = await captureOptionalPng(output.relative, state.next.snapshot);
  if (installed) {
    if (!sameFileAcrossPublicationRename(state.candidateIdentity, installed.identity)) {
      fail('GALLERY_DELETE_OUTPUT_CONFLICT', '未登记 copy 输出不属于候选文件对象', {
        status: 409
      });
    }
    await persistState({ ...state, phase: 'installed', publishedIdentity: installed.identity });
    return;
  }
  if (!prepared || !sameFileIdentity(prepared.identity, state.candidateIdentity)) {
    fail('GALLERY_DELETE_OUTPUT_CONFLICT', 'copy 输出候选身份发生变化', { status: 409 });
  }
  await lifecycleFault('before_lifecycle_output_namespace_move');
  try {
    await moveFileNoReplace(candidate.absolute, output.absolute);
  } catch (error) {
    if (error?.code === 'EEXIST') {
      fail('GALLERY_DELETE_OUTPUT_CONFLICT', '正式输出被并发写入者占用', { status: 409 });
    }
    throw error;
  }
  await syncGalleryDirectory(dirname(output.absolute));
  await lifecycleFault('after_lifecycle_output_namespace_unjournaled');
  const published = await captureOwnedPng(output.relative, state.next.snapshot);
  if (!sameFileAcrossPublicationRename(prepared.identity, published.identity)) {
    fail('GALLERY_DELETE_OUTPUT_CONFLICT', 'copy 输出安装后身份发生变化', { status: 409 });
  }
  await persistState({ ...state, phase: 'installed', publishedIdentity: published.identity });
  await lifecycleFault('after_lifecycle_output_namespace');
};
