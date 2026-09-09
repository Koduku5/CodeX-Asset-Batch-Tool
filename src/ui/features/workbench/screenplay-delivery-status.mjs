export function deriveScreenplayDeliveryStatus(status, excelComplete) {
  const blocks = status?.mergeBlocks ?? [];
  const analysisOwnsControls = Boolean(status?.run) && status.run.lifecycle !== 'completed'
    && (status.run.lifecycle === 'cancelled' || blocks.length === 0 || blocks.some(block => block.status !== 'committed'));
  const publication = status?.productionPublication ?? null;
  const publicationFinished = !analysisOwnsControls && publication?.state === 'published' && publication.verified === true;
  const deliveryFinished = !analysisOwnsControls && (publication ? publicationFinished : status?.run?.lifecycle === 'completed');
  return { publication, publicationFinished, deliveryFinished, analysisOwnsControls,
    completionRecoveryRequired: !analysisOwnsControls && !publication && excelComplete && !deliveryFinished };
}
