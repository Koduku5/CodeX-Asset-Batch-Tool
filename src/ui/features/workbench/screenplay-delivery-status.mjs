export function deriveScreenplayDeliveryStatus(status, excelComplete) {
  const publication = status?.productionPublication ?? null;
  const publicationFinished = publication?.state === 'published' && publication.verified === true;
  const deliveryFinished = publication ? publicationFinished : status?.run?.lifecycle === 'completed';
  return { publication, publicationFinished, deliveryFinished,
    completionRecoveryRequired: !publication && excelComplete && !deliveryFinished };
}
