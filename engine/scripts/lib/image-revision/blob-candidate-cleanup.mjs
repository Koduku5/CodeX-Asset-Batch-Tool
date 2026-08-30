import { assertSafeOutputPath } from '../pipeline_runtime.mjs';
import {
  captureFileIdentity,
  cleanupExactNamespaceEntry,
  sameCapturedFileIdentity,
  unlinkFileExact
} from '../exact-namespace.mjs';
import { syncDirectoryBestEffort } from '../pipeline-runtime/runtime-core.mjs';

export const unlinkBlobCandidateAnchored = ({
  paths,
  temporaryPath,
  expectedIdentity,
  conflict,
  syncDirectory = syncDirectoryBestEffort,
  maybeFault = () => {},
  faultStage = 'before_candidate_unlink',
  exactFaultStage = 'after_candidate_identity_before_exact_unlink',
  missingAllowed = false,
  platform = process.platform,
  unlinkExact = unlinkFileExact
}) => cleanupExactNamespaceEntry({
  root: paths.galleryBlobRoot,
  targetPath: temporaryPath,
  expectedIdentity,
  assertSafePath: assertSafeOutputPath,
  fileIdentity: captureFileIdentity,
  sameFileIdentity: sameCapturedFileIdentity,
  syncDirectory,
  conflict,
  missingMessage: '同一 Gallery operation 的 blob 发布候选在清理前消失',
  changedBeforeMessage: '同一 Gallery operation 的 blob 发布候选在清理前发生变化',
  changedDuringMessage: '同一 Gallery operation 的 blob 发布候选在精确清理时发生变化',
  maybeFault,
  beforeIdentityFaultStage: faultStage,
  afterIdentityFaultStage: exactFaultStage,
  faultPayload: () => ({ temporaryPath, expectedIdentity }),
  missingAllowed,
  platform,
  unlinkExact
});
