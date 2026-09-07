import { isObject } from '../pipeline_runtime.mjs';

export const hasOnlyKeys = (value, keys) => isObject(value)
  && Object.keys(value).sort().join("\0") === [...keys].sort().join("\0");

export const validCanonicalTimestamp = (value) => typeof value === "string"
  && value.length <= 64
  && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value;

export const validateFreezeCandidateRequest = (value) => {
  if (!hasOnlyKeys(value, [
    "version", "runId", "batchConfirmedAt", "batchFingerprint", "completionPolicy",
    "generationLimit", "enabledSheets", "analysisConcurrency", "createdAt",
  ])
    || value.version !== 1
    || !validCanonicalTimestamp(value.batchConfirmedAt)
    || !validCanonicalTimestamp(value.createdAt)) {
    throw new Error("冻结候选请求结构无效");
  }
  return value;
};

export const validateCandidateSnapshotReference = (value) => {
  if (!hasOnlyKeys(value, [
    "version", "runId", "batchConfirmedAt", "batchFingerprint",
    "candidateFingerprint", "scopeStartCursor",
  ])
    || value.version !== 1
    || !validCanonicalTimestamp(value.batchConfirmedAt)
    || !Number.isSafeInteger(value.scopeStartCursor)
    || value.scopeStartCursor < 0) {
    throw new Error("冻结候选引用结构无效");
  }
  return value;
};
