export const validAssetIdentity = (value) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join('|') === ['decision', 'entityId', 'identityCandidateId', 'visualId', 'visualVersion'].sort().join('|')
  && typeof value.identityCandidateId === 'string' && value.identityCandidateId.length > 0
  && typeof value.entityId === 'string' && typeof value.visualId === 'string'
  && Number.isSafeInteger(value.visualVersion) && value.visualVersion >= 0
  && ['reuse', 'new', 'pending'].includes(value.decision)
  && (value.decision === 'reuse' ? Boolean(value.entityId && value.visualId && value.visualVersion > 0)
    : value.visualId === '' && value.visualVersion === 0);
