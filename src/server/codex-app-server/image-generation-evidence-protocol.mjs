

// Keep 0.150 for persistence; audited for additive 0.153, future versions need review.
// broad "best effort" coercion would turn an unproven image into project data.
export const CODEX_IMAGE_GENERATION_EVIDENCE_PROTOCOL = '0.150';

export const MAX_CODEX_IMAGE_GENERATION_EVIDENCE_JSON_BYTES = 32 * 1024 * 1024;

export const VERIFIED_PROTOCOL_TOKEN = Object.freeze({
  version: 1,
  protocolVersion: CODEX_IMAGE_GENERATION_EVIDENCE_PROTOCOL,
  auditedSchemas: Object.freeze([
    'v2/ItemStartedNotification.json',
    'v2/ItemCompletedNotification.json',
    'v2/RawResponseItemCompletedNotification.json',
    'v2/ThreadReadResponse.json',
    'v2/TurnCompletedNotification.json'
  ])
});

// This is a capability token, not a serializable DTO.  Callers may use the
// parser only after their runtime gate has selected the audited 0.150 schema
// contract; look-alike/cloned JSON objects are deliberately rejected.
export const VERIFIED_CODEX_APP_SERVER_V0150_IMAGE_GENERATION_PROTOCOL =
  VERIFIED_PROTOCOL_TOKEN;
