export function deriveScreenplayDeliveryStatus(status) {
  const analysisOwnsControls = Boolean(status?.run) && status.run.lifecycle !== 'completed'
    && (status.run.lifecycle === 'cancelled' || status?.analysisReady !== true);
  const publication = status?.productionPublication ?? null;
  const publicationFinished = !analysisOwnsControls && publication?.state === 'published' && publication.verified === true;
  const deliveryFinished = !analysisOwnsControls && (publication ? publicationFinished : status?.run?.lifecycle === 'completed');
  return { publication, publicationFinished, deliveryFinished, analysisOwnsControls };
}
