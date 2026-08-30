export const REVISION_REQUEST_ID_PATTERN = /^[a-f0-9]{32}$/u;

// Queue persistence canonicalizes bounded text with trim() and relative paths
// before it writes them. Replay comparisons must use the same representation or
// a lost HTTP response can turn a legitimate retry into a false conflict.
const normalizedQueueText = (value) => String(value ?? '').trim();
const normalizedRelativePath = (value) => normalizedQueueText(value).replaceAll('\\', '/');

const sameReferenceSnapshots = (left, right) => Array.isArray(left)
  && Array.isArray(right)
  && left.length === right.length
  && left.every((reference, index) => {
    const expected = right[index];
    return reference?.imageId === expected?.imageId
      && normalizedRelativePath(reference?.sourcePath)
        === normalizedRelativePath(expected?.sourcePath)
      && reference?.sha256 === expected?.sha256
      && reference?.size === expected?.size;
  });

const samePresetSnapshot = (left, right) => (
  left === null && right === null
) || (
  left !== null && right !== null
  && left?.id === right?.id
  && left?.version === right?.version
  && left?.title === right?.title
);

export const matchesRevisionRequest = (item, request) => {
  const expectedOperation = request.operation ?? null;
  const actualOperation = item.operation ?? null;
  if (normalizedQueueText(item.assetKey) !== normalizedQueueText(request.assetKey)
    || normalizedQueueText(item.assetId) !== normalizedQueueText(request.assetId)
    || normalizedQueueText(item.assetName) !== normalizedQueueText(request.assetName)
    || normalizedQueueText(item.assetType) !== normalizedQueueText(request.assetType)
    || item.parentImageId !== request.parentImageId
    || normalizedRelativePath(item.sourcePath) !== normalizedRelativePath(request.sourcePath)
    || item.sourceSha256 !== request.sourceSha256
    || item.sourceSize !== request.sourceSize
    || normalizedQueueText(item.projectRootIdentity)
      !== normalizedQueueText(request.projectRootIdentity)
    || normalizedQueueText(item.basePrompt) !== normalizedQueueText(request.basePrompt)
    || normalizedQueueText(item.revisionInstruction)
      !== normalizedQueueText(request.revisionInstruction)
    || actualOperation !== expectedOperation) {
    return false;
  }
  if (expectedOperation === 'prompt_redraw') {
    return item.promptRedraw?.sourceImageId === request.promptRedraw?.sourceImageId
      && item.promptRedraw?.sourcePromptSource === request.promptRedraw?.sourcePromptSource
      && sameReferenceSnapshots(
        item.promptRedraw?.referenceSnapshots,
        request.promptRedraw?.referenceSnapshots
      );
  }
  return samePresetSnapshot(item.presetSnapshot ?? null, request.presetSnapshot ?? null);
};

export const matchesDurableReplayRequest = (
  items,
  { selectedImageIds, selectedReferenceIds, revisionInstruction, revisionMode, rootIdentity }
) => items.length === selectedImageIds.length
  && items.every((item, index) => {
    if (item.parentImageId !== selectedImageIds[index]
      || normalizedQueueText(item.projectRootIdentity) !== normalizedQueueText(rootIdentity)
      || normalizedQueueText(item.revisionInstruction)
        !== normalizedQueueText(revisionInstruction)) return false;
    if (revisionMode !== 'prompt_redraw') {
      return item.operation === undefined
        || item.operation === null
        || item.operation === 'derivation_revision';
    }
    const references = item.promptRedraw?.referenceSnapshots;
    return item.operation === 'prompt_redraw'
      && item.promptRedraw?.sourceImageId === selectedImageIds[index]
      && Array.isArray(references)
      && references.length === selectedReferenceIds.length
      && references.every((reference, referenceIndex) => (
        reference.imageId === selectedReferenceIds[referenceIndex]
      ));
  });
