const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const FORMAL_ELIGIBILITY_PATTERN = /^formal:[a-f0-9]{64}$/u;
const ASSET_TABLE_ELIGIBILITY_PATTERN = /^asset-table:[a-f0-9]{64}$/u;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const cleanText = (value) => typeof value === 'string' ? value.trim() : '';

const validExternalAssetRegistrationRecord = (registration) => isObject(registration)
  && registration.version === 1
  && registration.source === 'external-workbook'
  && cleanText(registration.filename)
  && SHA256_PATTERN.test(cleanText(registration.sha256))
  && Number.isFinite(Date.parse(registration.registeredAt))
  && Number.isInteger(registration.assetCount)
  && registration.assetCount >= 1
  && registration.assetCount <= 50_000;

const validCompactExternalAssetRegistration = (registration) => (
  validExternalAssetRegistrationRecord(registration)
  && Object.keys(registration).sort().join('\0') === [
    'assetCount', 'filename', 'registeredAt', 'sha256', 'source', 'version'
  ].join('\0')
);

const validCompactAssetTableSource = (source) => isObject(source)
  && Object.keys(source).sort().join('\0') === [
    'assetCount', 'filename', 'importedAt', 'sha256', 'source', 'version'
  ].join('\0')
  && source.version === 1
  && source.source === 'selected-asset-workbook'
  && cleanText(source.filename)
  && SHA256_PATTERN.test(cleanText(source.sha256))
  && Number.isFinite(Date.parse(source.importedAt))
  && Number.isInteger(source.assetCount)
  && source.assetCount >= 1
  && source.assetCount <= 50_000;

export const validPendingExternalAssetRegistration = (queue) => {
  const registration = queue?.assetRegistration;
  return validExternalAssetRegistrationRecord(registration)
    && queue?.version === 4
    && queue?.registrationPendingBuild === true
    && Array.isArray(queue?.items)
    && queue.items.length <= 100_000;
};

export const inspectImageQueueAssetSource = (queue) => {
  const eligibilityFingerprint = cleanText(queue?.eligibilityFingerprint);
  const hasAssetRegistration = Object.hasOwn(queue, 'assetRegistration');
  const hasAssetTableSource = Object.hasOwn(queue, 'assetTableSource');
  const usesCurrentFormalAssets = FORMAL_ELIGIBILITY_PATTERN.test(eligibilityFingerprint);
  const usesSelectedAssetTable = ASSET_TABLE_ELIGIBILITY_PATTERN.test(eligibilityFingerprint);
  const assetRegistration = hasAssetRegistration
    && validCompactExternalAssetRegistration(queue.assetRegistration)
    && usesCurrentFormalAssets
    ? Object.freeze({ ...queue.assetRegistration })
    : null;
  const assetTableSource = hasAssetTableSource
    && validCompactAssetTableSource(queue.assetTableSource)
    && usesSelectedAssetTable
    && eligibilityFingerprint === `asset-table:${queue.assetTableSource.sha256}`
    ? Object.freeze({ ...queue.assetTableSource })
    : null;
  return Object.freeze({
    assetRegistration,
    assetTableSource,
    usesCurrentFormalAssets,
    usesSelectedAssetTable,
    valid: !(hasAssetRegistration && assetRegistration === null)
      && !(hasAssetTableSource && assetTableSource === null)
      && usesSelectedAssetTable === hasAssetTableSource
      && !(usesSelectedAssetTable && hasAssetRegistration)
      && (SHA256_PATTERN.test(eligibilityFingerprint)
        || usesCurrentFormalAssets || usesSelectedAssetTable)
  });
};
