const MANIFEST_FIELDS = Object.freeze([
  'protocolVersion', 'layoutVersion', 'owner', 'sourceManifest', 'createdAt', 'updatedAt'
]);
const SOURCE_FIELDS = Object.freeze(['name', 'size', 'sha256']);
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const TIMEZONE_PATTERN = /(?:Z|[+-][0-9]{2}:[0-9]{2})$/u;

const exactKeys = (value, fields) => value
  && typeof value === 'object'
  && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [...fields].sort().join('\0');

const validTimestamp = (value) => typeof value === 'string'
  && TIMEZONE_PATTERN.test(value)
  && Number.isFinite(Date.parse(value));

export const isValidScreenplaySourceManifest = (value) => {
  if (!Array.isArray(value) || value.length === 0) return false;
  const names = new Set();
  for (const item of value) {
    if (!exactKeys(item, SOURCE_FIELDS)
      || typeof item.name !== 'string'
      || !item.name.trim()
      || item.name === '.'
      || item.name === '..'
      || item.name.includes('/')
      || item.name.includes('\\')
      || !Number.isSafeInteger(item.size)
      || item.size <= 0
      || typeof item.sha256 !== 'string'
      || !SHA256_PATTERN.test(item.sha256)
      || names.has(item.name)) return false;
    names.add(item.name);
  }
  return true;
};

export const validateScreenplayManifest = (value, {
  protocolVersion,
  owner,
  supportedLayoutVersions,
  expectedLayoutVersion = null
}) => {
  if (!exactKeys(value, MANIFEST_FIELDS)
    || value.protocolVersion !== protocolVersion
    || value.owner !== owner
    || !supportedLayoutVersions.includes(value.layoutVersion)
    || (expectedLayoutVersion !== null && value.layoutVersion !== expectedLayoutVersion)
    || !isValidScreenplaySourceManifest(value.sourceManifest)
    || !validTimestamp(value.createdAt)
    || !validTimestamp(value.updatedAt)) {
    throw new TypeError('screenplay storage manifest violates its protocol');
  }
  return value;
};
