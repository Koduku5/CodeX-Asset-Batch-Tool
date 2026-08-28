import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { makeImagegenExecScript } from '../../engine/scripts/lib/imagegen-exec-script.mjs';
import {
  JOURNAL_FILENAME,
  extensionFor,
  hashText,
  managedTurnInput,
  referenceInputsFor
} from './imagegen-production-coordinator-contracts.mjs';

export const createImagegenProductionPreparationPort = ({
  workspace,
  createJournal,
  createReceipt
}) => {
  const stageInputs = async ({ execution, claim, fence }) => {
    const staging = await workspace.prepareClaimStaging({
      projectId: fence.projectId,
      lane: fence.lane,
      executionId: fence.executionId,
      claimId: fence.claimId
    });
    const copied = [];
    for (const input of referenceInputsFor(claim)) {
      copied.push(await workspace.copyInput({
        projectId: fence.projectId,
        lane: fence.lane,
        executionId: fence.executionId,
        claimId: fence.claimId,
        inputId: input.inputId,
        inputRole: input.role,
        fileExtension: extensionFor(input.path),
        sourcePath: input.path,
        expectedSourceFingerprint: input.expectedSourceFingerprint
      }));
    }
    const source = copied.find((entry, index) => referenceInputsFor(claim)[index].role === 'source');
    const referenceFingerprints = copied
      .filter((entry, index) => referenceInputsFor(claim)[index].role === 'reference')
      .map((entry) => entry.receipt.sourceFingerprint);
    const stagedReferencePaths = copied.map((entry) => entry.inputPath);
    const execScript = makeImagegenExecScript({
      prompt: claim.imagegenRequest.prompt,
      referencedImagePaths: stagedReferencePaths
    });
    return Object.freeze({
      staging,
      execScript,
      input: managedTurnInput({ execScript, fence, queueItemKey: claim.queueItemKey }),
      promptSha256: hashText(claim.imagegenRequest.prompt),
      sourceImageFingerprint: source?.receipt.sourceFingerprint ?? null,
      referenceFingerprints: Object.freeze(referenceFingerprints),
      stagedReferencePaths: Object.freeze(stagedReferencePaths),
      execution
    });
  };

  const initializeAuthorities = async ({ execution, claim, fence, staged, generatedImagesRoot }) => {
    await mkdir(execution.projectStateRoot, { recursive: true });
    const journal = createJournal({
      journalFile: join(execution.projectStateRoot, JOURNAL_FILENAME[fence.lane]),
      projectId: fence.projectId,
      projectRootIdentity: execution.projectRootIdentity,
      lane: fence.lane
    });
    const identity = Object.freeze({
      ...fence,
      projectRootIdentity: execution.projectRootIdentity
    });
    const receipt = createReceipt({
      receiptFile: join(staged.staging.stagingPath, 'invocation-receipt.v1.json'),
      generatedImagesRoot
    });
    const initialization = Object.freeze({
      queueItemKey: claim.queueItemKey,
      fence,
      promptSha256: staged.promptSha256,
      sourceImageFingerprint: staged.sourceImageFingerprint,
      referenceFingerprints: staged.referenceFingerprints
    });
    await journal.initializeClaim(initialization);
    await receipt.initializeClaim({
      identity,
      promptSha256: staged.promptSha256,
      sourceImageFingerprint: staged.sourceImageFingerprint,
      referenceFingerprints: staged.referenceFingerprints
    });
    return Object.freeze({ journal, receipt, identity });
  };

  return Object.freeze({ initializeAuthorities, stageInputs });
};
