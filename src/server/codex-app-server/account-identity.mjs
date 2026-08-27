import { createHash } from 'node:crypto';

const DOMAIN = 'ka-codex-account-identity-v1\0';

const isRecord = (value) => value !== null
  && typeof value === 'object'
  && !Array.isArray(value);

const canonicalize = (value, seen = new Set()) => {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError('Codex account identity cannot contain cycles');
    seen.add(value);
    const result = value.map((entry) => canonicalize(entry, seen));
    seen.delete(value);
    return result;
  }
  if (!isRecord(value)) {
    throw new TypeError('Codex account identity must contain only JSON values');
  }
  if (seen.has(value)) throw new TypeError('Codex account identity cannot contain cycles');
  seen.add(value);
  const result = {};
  for (const key of Object.keys(value).sort()) {
    if (key.length === 0) throw new TypeError('Codex account identity keys cannot be empty');
    result[key] = canonicalize(value[key], seen);
  }
  seen.delete(value);
  return result;
};

/**
 * Produces the opaque account namespace used by the global ImageGen scheduler.
 * The source account object is never returned or persisted by this helper.
 */
export const createAccountIdentityHash = (account) => {
  if (!isRecord(account) || Object.keys(account).length === 0) {
    throw new TypeError('Codex account identity must be a non-empty object');
  }
  const canonical = JSON.stringify(canonicalize(account));
  return createHash('sha256').update(DOMAIN, 'utf8').update(canonical, 'utf8').digest('hex');
};
