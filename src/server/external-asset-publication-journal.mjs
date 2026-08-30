const SHA256 = /^[a-f0-9]{64}$/u;
const PREVIOUS_FIELDS = [
  'builtinPromptPreset',
  'externalAssetRegistration',
  'imageQueue',
  'promptBranchMatches'
];

const journalSnapshot = (snapshot) => Object.freeze({
  exists: snapshot.exists,
  sha256: snapshot.sha256,
  value: snapshot.value
});

export const createExternalAssetPublicationJournal = ({
  operationId,
  expectedCurrentRef,
  registrationSha256,
  queueSha256,
  assetsSha256,
  previousCompatibility
}) => Object.freeze({
  version: 1,
  kind: 'external-asset-formal-publication',
  operationId,
  expectedCurrentRef,
  registrationSha256,
  queueSha256,
  assetsSha256,
  previousCompatibility: Object.freeze(Object.fromEntries(
    Object.entries(previousCompatibility).map(([key, snapshot]) => [key, journalSnapshot(snapshot)])
  ))
});

const validSnapshot = (value) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === 'exists\0sha256\0value'
  && typeof value.exists === 'boolean'
  && (value.exists
    ? SHA256.test(value.sha256) && value.value !== undefined
    : value.sha256 === null && value.value === null);

export const validateExternalAssetPublicationJournal = (value) => {
  const fields = [
    'assetsSha256',
    'expectedCurrentRef',
    'kind',
    'operationId',
    'previousCompatibility',
    'queueSha256',
    'registrationSha256',
    'version'
  ];
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join('\0') !== fields.join('\0')
    || value.version !== 1 || value.kind !== 'external-asset-formal-publication'
    || typeof value.operationId !== 'string'
    || !SHA256.test(value.registrationSha256)
    || !SHA256.test(value.queueSha256)
    || !SHA256.test(value.assetsSha256)
    || !value.previousCompatibility || typeof value.previousCompatibility !== 'object'
    || Array.isArray(value.previousCompatibility)
    || Object.keys(value.previousCompatibility).sort().join('\0') !== PREVIOUS_FIELDS.join('\0')
    || !PREVIOUS_FIELDS.every((field) => validSnapshot(value.previousCompatibility[field]))) {
    throw new TypeError('External asset publication journal is invalid');
  }
  return value;
};

const restoreOperation = (target, snapshot, expectedCurrent) => ({
  action: snapshot.exists ? 'write-json' : 'delete',
  target,
  ...(snapshot.exists ? { value: snapshot.value } : {}),
  expectedBeforeExists: expectedCurrent.exists,
  expectedBeforeSha256: expectedCurrent.sha256
});

export const compatibilityRollbackOperations = ({ storage, journal, journalSha256 }) => [
  restoreOperation(
    storage.builtinPromptPreset,
    journal.previousCompatibility.builtinPromptPreset,
    { exists: false, sha256: null }
  ),
  restoreOperation(
    storage.promptBranchMatches,
    journal.previousCompatibility.promptBranchMatches,
    { exists: false, sha256: null }
  ),
  restoreOperation(
    storage.externalAssetRegistration,
    journal.previousCompatibility.externalAssetRegistration,
    { exists: true, sha256: journal.registrationSha256 }
  ),
  restoreOperation(
    storage.imageQueue,
    journal.previousCompatibility.imageQueue,
    { exists: true, sha256: journal.queueSha256 }
  ),
  {
    action: 'delete',
    target: storage.externalAssetPublicationJournal,
    expectedBeforeExists: true,
    expectedBeforeSha256: journalSha256
  }
];
