CREATE TABLE IF NOT EXISTS semantic_spans (
    span_id VARCHAR PRIMARY KEY,
    block_id VARCHAR NOT NULL,
    parent_span_id VARCHAR,
    span_kind VARCHAR NOT NULL CHECK (span_kind IN ('CLAUSE', 'EVENT', 'ARGUMENT')),
    ordinal INTEGER NOT NULL,
    source_start INTEGER NOT NULL,
    source_end INTEGER NOT NULL,
    semantic_start INTEGER NOT NULL,
    semantic_end INTEGER NOT NULL,
    subject_id VARCHAR,
    candidate_key VARCHAR,
    role VARCHAR,
    producer VARCHAR NOT NULL,
    diagnostics JSON NOT NULL DEFAULT '[]',
    compiler_version INTEGER NOT NULL,
    commit_seq BIGINT NOT NULL,
    UNIQUE (block_id, parent_span_id, span_kind, ordinal)
);

CREATE TABLE IF NOT EXISTS semantic_assertions (
    assertion_id VARCHAR PRIMARY KEY,
    span_id VARCHAR NOT NULL,
    subject_id VARCHAR,
    predicate VARCHAR NOT NULL CHECK (predicate IN ('EVENT_MODALITY', 'DELIVERY', 'SUBJECT_PRESENCE')),
    value VARCHAR NOT NULL,
    stance VARCHAR NOT NULL CHECK (stance IN ('SUPPORT', 'REFUTE', 'ABSTAIN')),
    producer VARCHAR NOT NULL CHECK (producer IN ('PARSER_RULE', 'LOCAL_RULE', 'AGENT')),
    authority VARCHAR NOT NULL CHECK (authority IN ('HARD', 'ADVISORY', 'DECISIVE')),
    producer_ref JSON NOT NULL,
    producer_version VARCHAR NOT NULL,
    input_sha256 VARCHAR,
    payload_sha256 VARCHAR,
    commit_seq BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS semantic_resolutions (
    event_id VARCHAR NOT NULL,
    scope_key VARCHAR NOT NULL,
    subject_id VARCHAR,
    predicate VARCHAR NOT NULL CHECK (predicate IN ('EVENT_MODALITY', 'DELIVERY', 'SUBJECT_PRESENCE')),
    status VARCHAR NOT NULL CHECK (status IN ('SUPPORTED', 'REFUTED', 'UNKNOWN', 'CONFLICT')),
    resolved_values VARCHAR[] NOT NULL DEFAULT [],
    support_assertion_ids VARCHAR[] NOT NULL DEFAULT [],
    refute_assertion_ids VARCHAR[] NOT NULL DEFAULT [],
    overridden_assertion_ids VARCHAR[] NOT NULL DEFAULT [],
    reason_code VARCHAR NOT NULL,
    resolver_version INTEGER NOT NULL,
    commit_seq BIGINT NOT NULL,
    PRIMARY KEY (event_id, scope_key, predicate)
);

CREATE OR REPLACE VIEW resolved_semantic_view AS
SELECT
    b.block_id,
    b.episode,
    b.scene_id,
    b.ordinal AS block_ordinal,
    b.block_type,
    b.speaker,
    b.raw_text AS block_text,
    clause.span_id AS clause_id,
    clause.ordinal AS clause_ordinal,
    clause.source_start AS clause_source_start,
    clause.source_end AS clause_source_end,
    substr(b.raw_text, clause.source_start + 1,
           clause.source_end - clause.source_start) AS clause_text,
    event.span_id AS event_id,
    event.ordinal AS event_ordinal,
    r.subject_id,
    event.source_start,
    event.source_end,
    substr(b.raw_text, event.source_start + 1, event.source_end - event.source_start)
        AS evidence_text,
    r.predicate,
    r.status,
    r.resolved_values,
    r.support_assertion_ids,
    r.refute_assertion_ids,
    r.overridden_assertion_ids,
    r.reason_code,
    r.resolver_version,
    r.commit_seq
FROM semantic_resolutions r
JOIN semantic_spans event
  ON event.span_id = r.event_id AND event.span_kind = 'EVENT'
JOIN semantic_spans clause
  ON clause.span_id = event.parent_span_id AND clause.span_kind = 'CLAUSE'
JOIN blocks b ON b.block_id = event.block_id;

CREATE OR REPLACE VIEW resolved_semantic_arguments_view AS
SELECT
    event.block_id,
    argument.parent_span_id AS event_id,
    argument.span_id AS argument_id,
    argument.ordinal AS argument_ordinal,
    argument.subject_id,
    argument.candidate_key,
    argument.role,
    argument.source_start,
    argument.source_end,
    substr(b.raw_text, argument.source_start + 1,
           argument.source_end - argument.source_start) AS argument_text,
    argument.commit_seq
FROM semantic_spans argument
JOIN semantic_spans event
  ON event.span_id = argument.parent_span_id AND event.span_kind = 'EVENT'
JOIN blocks b ON b.block_id = event.block_id
WHERE argument.span_kind = 'ARGUMENT';
