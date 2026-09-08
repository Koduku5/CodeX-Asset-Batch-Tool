export const validAssetIdentity = (value) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join('|') === ['decision', 'entityId', 'identityCandidateId', 'visualId', 'visualVersion',
    ...(Object.hasOwn(value, 'referenceVisualId') ? ['referenceVisualId', 'referenceVisualVersion'] : [])].sort().join('|')
  && typeof value.identityCandidateId === 'string' && value.identityCandidateId.length > 0
  && typeof value.entityId === 'string' && typeof value.visualId === 'string'
  && Number.isSafeInteger(value.visualVersion) && value.visualVersion >= 0
  && ['reuse', 'new', 'pending'].includes(value.decision)
  && (!Object.hasOwn(value, 'referenceVisualId') || (value.decision === 'new' && Boolean(value.entityId)
    && typeof value.referenceVisualId === 'string' && value.referenceVisualId.length > 0
    && Number.isSafeInteger(value.referenceVisualVersion) && value.referenceVisualVersion > 0))
  && (value.decision === 'reuse' ? Boolean(value.entityId && value.visualId && value.visualVersion > 0)
    : value.visualId === '' && value.visualVersion === 0);
