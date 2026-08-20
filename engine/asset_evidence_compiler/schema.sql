CREATE TABLE IF NOT EXISTS engine_meta (
    key VARCHAR PRIMARY KEY,
    value JSON NOT NULL
);

CREATE SEQUENCE IF NOT EXISTS commit_seq START 1;

CREATE TABLE IF NOT EXISTS blocks (
    block_id VARCHAR PRIMARY KEY,
    episode INTEGER NOT NULL,
    scene_id VARCHAR NOT NULL,
    ordinal INTEGER NOT NULL,
    block_type VARCHAR NOT NULL,
    speaker VARCHAR,
    raw_text VARCHAR NOT NULL,
    commit_seq BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS receipts (
    receipt_id VARCHAR PRIMARY KEY,
    packet_id VARCHAR NOT NULL,
    payload_sha256 VARCHAR NOT NULL,
    source_sha256 VARCHAR NOT NULL,
    committed_at TIMESTAMP NOT NULL DEFAULT current_timestamp,
    commit_seq BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS local_subjects (
    subject_id VARCHAR PRIMARY KEY,
    packet_id VARCHAR NOT NULL,
    episode INTEGER NOT NULL,
    scene_id VARCHAR NOT NULL,
    domain VARCHAR NOT NULL,
    surface VARCHAR NOT NULL,
    normalized_surface VARCHAR NOT NULL,
    aliases VARCHAR[] NOT NULL DEFAULT [],
    identity_anchors VARCHAR[] NOT NULL DEFAULT [],
    relation_anchors VARCHAR[] NOT NULL DEFAULT [],
    evidence_block_ids VARCHAR[] NOT NULL,
    source_category VARCHAR,
    attributes JSON NOT NULL DEFAULT '{}',
    commit_seq BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS appearances (
    appearance_id VARCHAR PRIMARY KEY,
    subject_id VARCHAR NOT NULL,
    episode INTEGER NOT NULL,
    scene_id VARCHAR NOT NULL,
    order_in_episode INTEGER NOT NULL,
    presence_mode VARCHAR NOT NULL,
    requires_independent_reference BOOLEAN NOT NULL,
    production_reason VARCHAR,
    visual_facts VARCHAR[] NOT NULL DEFAULT [],
    evidence_block_ids VARCHAR[] NOT NULL,
    commit_seq BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS appearance_visual_cues (
    appearance_id VARCHAR NOT NULL,
    cue_ordinal INTEGER NOT NULL,
    dimension VARCHAR NOT NULL,
    form_relevant BOOLEAN NOT NULL,
    statement VARCHAR NOT NULL,
    evidence_block_ids VARCHAR[] NOT NULL,
    commit_seq BIGINT NOT NULL,
    PRIMARY KEY (appearance_id, cue_ordinal)
);

CREATE TABLE IF NOT EXISTS relations (
    relation_id VARCHAR PRIMARY KEY,
    source_subject_id VARCHAR NOT NULL,
    predicate VARCHAR NOT NULL,
    target_subject_id VARCHAR NOT NULL,
    statement VARCHAR NOT NULL,
    evidence_block_ids VARCHAR[] NOT NULL,
    commit_seq BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS change_events (
    event_id VARCHAR PRIMARY KEY,
    subject_id VARCHAR NOT NULL,
    change_kind VARCHAR NOT NULL,
    statement VARCHAR NOT NULL,
    evidence_block_ids VARCHAR[] NOT NULL,
    commit_seq BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS exclusions (
    exclusion_id VARCHAR PRIMARY KEY,
    packet_id VARCHAR NOT NULL,
    item VARCHAR NOT NULL,
    reason VARCHAR NOT NULL,
    evidence_block_ids VARCHAR[] NOT NULL,
    commit_seq BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS exclusion_promotions (
    promotion_id VARCHAR PRIMARY KEY,
    exclusion_id VARCHAR NOT NULL,
    subject_id VARCHAR NOT NULL,
    appearance_id VARCHAR NOT NULL,
    payload JSON NOT NULL,
    commit_seq BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS facts (
    fact_id VARCHAR PRIMARY KEY,
    subject_id VARCHAR,
    fact_kind VARCHAR NOT NULL,
    predicate VARCHAR NOT NULL,
    statement VARCHAR NOT NULL,
    evidence_block_ids VARCHAR[] NOT NULL,
    valid_from_episode INTEGER,
    valid_to_episode INTEGER,
    commit_seq BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS pair_features (
    left_id VARCHAR NOT NULL,
    right_id VARCHAR NOT NULL,
    domain VARCHAR NOT NULL,
    features JSON NOT NULL,
    model_input_version VARCHAR NOT NULL,
    PRIMARY KEY (left_id, right_id, model_input_version)
);

-- V4 hot-path representation of the exhaustive compatible-domain matrix.
--
-- ``pair_features`` remains the legacy-run storage table. New V4 runs write
-- only the typed table so the same O(n^2) payload is not duplicated as JSON.
-- ``pair_features_compat`` below reconstructs the legacy diagnostic shape on
-- demand. Normalized surfaces deliberately remain on ``local_subjects`` and
-- are joined by id instead of being repeated O(n^2) times here.
CREATE TABLE IF NOT EXISTS pair_features_v4 (
    left_id VARCHAR NOT NULL,
    right_id VARCHAR NOT NULL,
    domain VARCHAR NOT NULL,
    exact_surface BOOLEAN NOT NULL,
    alias_overlap INTEGER NOT NULL,
    identity_anchor_overlap INTEGER NOT NULL,
    relation_anchor_overlap INTEGER NOT NULL,
    rapidfuzz_ratio DOUBLE NOT NULL,
    rapidfuzz_wratio DOUBLE NOT NULL,
    rapidfuzz_partial_ratio DOUBLE NOT NULL,
    jaro_winkler DOUBLE NOT NULL,
    common_suffix_length INTEGER NOT NULL,
    same_scene BOOLEAN NOT NULL,
    episode_distance INTEGER NOT NULL,
    match_probability DOUBLE NOT NULL,
    match_weight DOUBLE NOT NULL,
    terminal_state VARCHAR NOT NULL,
    scoring_model_version VARCHAR NOT NULL,
    model_input_version VARCHAR NOT NULL,
    typed_schema_version VARCHAR NOT NULL,
    PRIMARY KEY (left_id, right_id, model_input_version),
    CHECK (left_id < right_id)
);

-- Cold compatibility surface for diagnostics which still expect the former
-- JSON document. Typed V4 rows take precedence; untouched legacy rows remain
-- visible without migrating or rewriting old runs.
CREATE OR REPLACE VIEW pair_features_compat AS
SELECT
    v.left_id,
    v.right_id,
    v.domain,
    to_json(struct_pack(
        left_id := v.left_id,
        right_id := v.right_id,
        domain := v.domain,
        normalized_surface_left := l.normalized_surface,
        normalized_surface_right := r.normalized_surface,
        exact_surface := v.exact_surface,
        alias_overlap := v.alias_overlap,
        identity_anchor_overlap := v.identity_anchor_overlap,
        relation_anchor_overlap := v.relation_anchor_overlap,
        rapidfuzz_ratio := v.rapidfuzz_ratio,
        rapidfuzz_wratio := v.rapidfuzz_wratio,
        rapidfuzz_partial_ratio := v.rapidfuzz_partial_ratio,
        jaro_winkler := v.jaro_winkler,
        common_suffix_length := v.common_suffix_length,
        same_scene := v.same_scene,
        episode_distance := v.episode_distance
    )) AS features,
    v.model_input_version
FROM pair_features_v4 v
JOIN local_subjects l ON l.subject_id = v.left_id
JOIN local_subjects r ON r.subject_id = v.right_id
UNION ALL
SELECT
    f.left_id,
    f.right_id,
    f.domain,
    f.features,
    f.model_input_version
FROM pair_features f
WHERE NOT EXISTS (
    SELECT 1
    FROM pair_features_v4 v
    WHERE v.left_id = f.left_id
      AND v.right_id = f.right_id
      AND v.model_input_version = f.model_input_version
);

CREATE TABLE IF NOT EXISTS pair_scores (
    left_id VARCHAR NOT NULL,
    right_id VARCHAR NOT NULL,
    model_version VARCHAR NOT NULL,
    match_probability DOUBLE NOT NULL,
    match_weight DOUBLE NOT NULL,
    terminal_state VARCHAR NOT NULL,
    PRIMARY KEY (left_id, right_id, model_version)
);

CREATE TABLE IF NOT EXISTS hard_constraints (
    constraint_id VARCHAR PRIMARY KEY,
    left_id VARCHAR NOT NULL,
    right_id VARCHAR NOT NULL,
    kind VARCHAR NOT NULL,
    reason VARCHAR NOT NULL,
    evidence_block_ids VARCHAR[] NOT NULL
);

CREATE TABLE IF NOT EXISTS entity_memberships (
    run_id VARCHAR NOT NULL,
    entity_id VARCHAR NOT NULL,
    subject_id VARCHAR NOT NULL,
    solver_version VARCHAR NOT NULL,
    PRIMARY KEY (run_id, subject_id)
);

CREATE TABLE IF NOT EXISTS entities (
    run_id VARCHAR NOT NULL,
    entity_id VARCHAR NOT NULL,
    domain VARCHAR NOT NULL,
    canonical_surface VARCHAR NOT NULL,
    aliases VARCHAR[] NOT NULL,
    first_episode INTEGER NOT NULL,
    last_episode INTEGER NOT NULL,
    has_visual_presence BOOLEAN NOT NULL,
    produces_asset_candidate BOOLEAN NOT NULL,
    solver_version VARCHAR NOT NULL,
    PRIMARY KEY (run_id, entity_id)
);

CREATE TABLE IF NOT EXISTS solver_runs (
    run_id VARCHAR NOT NULL,
    component_id VARCHAR NOT NULL,
    status VARCHAR NOT NULL,
    objective_value DOUBLE NOT NULL,
    best_objective_bound DOUBLE,
    wall_time_seconds DOUBLE NOT NULL,
    deterministic_time_seconds DOUBLE NOT NULL,
    conflicts BIGINT NOT NULL,
    branches BIGINT NOT NULL,
    PRIMARY KEY (run_id, component_id)
);

CREATE TABLE IF NOT EXISTS agent_judgements (
    run_id VARCHAR NOT NULL,
    component_id VARCHAR NOT NULL,
    decision_key VARCHAR NOT NULL,
    decision_kind VARCHAR NOT NULL,
    member_ids VARCHAR[] NOT NULL,
    relation VARCHAR,
    evidence_block_ids VARCHAR[] NOT NULL,
    PRIMARY KEY (run_id, component_id, decision_key)
);

CREATE TABLE IF NOT EXISTS entity_relations (
    run_id VARCHAR NOT NULL,
    relation_id VARCHAR NOT NULL,
    source_entity_id VARCHAR NOT NULL,
    target_entity_id VARCHAR NOT NULL,
    relation VARCHAR NOT NULL,
    evidence_block_ids VARCHAR[] NOT NULL,
    PRIMARY KEY (run_id, relation_id)
);

CREATE TABLE IF NOT EXISTS human_components (
    run_id VARCHAR NOT NULL,
    component_id VARCHAR NOT NULL,
    unresolved_pairs JSON NOT NULL,
    PRIMARY KEY (run_id, component_id)
);

CREATE TABLE IF NOT EXISTS form_memberships (
    run_id VARCHAR NOT NULL,
    entity_id VARCHAR NOT NULL,
    form_id VARCHAR NOT NULL,
    appearance_id VARCHAR NOT NULL,
    solver_version VARCHAR NOT NULL,
    PRIMARY KEY (run_id, appearance_id)
);

CREATE TABLE IF NOT EXISTS forms (
    run_id VARCHAR NOT NULL,
    entity_id VARCHAR NOT NULL,
    form_id VARCHAR NOT NULL,
    label VARCHAR NOT NULL,
    form_kind VARCHAR NOT NULL,
    requires_separate_production_asset BOOLEAN NOT NULL,
    visual_facts JSON NOT NULL,
    evidence_block_ids VARCHAR[] NOT NULL,
    solver_version VARCHAR NOT NULL,
    PRIMARY KEY (run_id, form_id)
);

CREATE TABLE IF NOT EXISTS form_evidence_links (
    run_id VARCHAR NOT NULL,
    form_id VARCHAR NOT NULL,
    appearance_id VARCHAR NOT NULL,
    PRIMARY KEY (run_id, form_id, appearance_id)
);

CREATE TABLE IF NOT EXISTS form_transitions (
    run_id VARCHAR NOT NULL,
    entity_id VARCHAR NOT NULL,
    event_id VARCHAR NOT NULL,
    from_form_id VARCHAR,
    to_form_id VARCHAR,
    production_impact VARCHAR NOT NULL,
    evidence_block_ids VARCHAR[] NOT NULL,
    PRIMARY KEY (run_id, event_id)
);

CREATE TABLE IF NOT EXISTS visual_adjudications (
    run_id VARCHAR NOT NULL,
    case_id VARCHAR NOT NULL,
    entity_id VARCHAR NOT NULL,
    payload JSON NOT NULL,
    PRIMARY KEY (run_id, case_id)
);

CREATE TABLE IF NOT EXISTS visual_human_components (
    run_id VARCHAR NOT NULL,
    case_id VARCHAR NOT NULL,
    unresolved JSON NOT NULL,
    PRIMARY KEY (run_id, case_id)
);

CREATE TABLE IF NOT EXISTS production_decisions (
    run_id VARCHAR NOT NULL,
    entity_id VARCHAR NOT NULL,
    include BOOLEAN NOT NULL,
    route VARCHAR,
    production_form_ids VARCHAR[] NOT NULL,
    suppress_into_entity_id VARCHAR,
    suppression_mode VARCHAR,
    reason_code VARCHAR NOT NULL,
    reason VARCHAR NOT NULL,
    evidence_block_ids VARCHAR[] NOT NULL,
    PRIMARY KEY (run_id, entity_id)
);

CREATE TABLE IF NOT EXISTS production_assets (
    run_id VARCHAR NOT NULL,
    asset_id VARCHAR NOT NULL,
    canonical_entity_id VARCHAR NOT NULL,
    source_entity_id VARCHAR NOT NULL,
    form_id VARCHAR NOT NULL,
    route VARCHAR NOT NULL,
    asset_name VARCHAR NOT NULL,
    script_facts JSON NOT NULL,
    visual_facts JSON NOT NULL,
    world_constraints JSON NOT NULL,
    base_design_input JSON NOT NULL,
    form_design_input JSON NOT NULL,
    design_proposals JSON NOT NULL,
    evidence_block_ids VARCHAR[] NOT NULL,
    PRIMARY KEY (run_id, asset_id)
);

CREATE TABLE IF NOT EXISTS stage_events (
    event_id VARCHAR PRIMARY KEY,
    run_id VARCHAR NOT NULL,
    packet_id VARCHAR,
    episode INTEGER,
    stage VARCHAR NOT NULL,
    started_at TIMESTAMP NOT NULL,
    finished_at TIMESTAMP,
    agent_seconds DOUBLE NOT NULL DEFAULT 0,
    -- Usage fields are nullable on purpose.  A missing SDK counter is not a
    -- measured zero and must remain distinguishable in benchmark reports.
    input_tokens BIGINT,
    cached_input_tokens BIGINT,
    cache_write_input_tokens BIGINT,
    output_tokens BIGINT,
    reasoning_output_tokens BIGINT,
    retry_count INTEGER NOT NULL DEFAULT 0,
    details JSON NOT NULL DEFAULT '{}'
);

-- Durable hand-off from the authoritative DuckDB transaction to the
-- rebuildable SQLite FTS5 projection.  Rows are deleted only after SQLite has
-- acknowledged their commit sequence.
CREATE TABLE IF NOT EXISTS fts_outbox (
    commit_seq BIGINT NOT NULL,
    operation VARCHAR NOT NULL,
    record_key VARCHAR NOT NULL,
    evidence_type VARCHAR NOT NULL DEFAULT '',
    raw_text VARCHAR NOT NULL DEFAULT '',
    normalized_surface VARCHAR NOT NULL DEFAULT '',
    PRIMARY KEY (
        commit_seq, operation, record_key,
        evidence_type, normalized_surface
    )
);

CREATE TABLE IF NOT EXISTS pair_audit (
    left_id VARCHAR NOT NULL,
    right_id VARCHAR NOT NULL,
    model_input_version VARCHAR NOT NULL,
    state VARCHAR NOT NULL,
    source_packet_id VARCHAR NOT NULL,
    commit_seq BIGINT NOT NULL,
    PRIMARY KEY (left_id, right_id, model_input_version)
);

CREATE TABLE IF NOT EXISTS run_checkpoints (
    run_id VARCHAR NOT NULL,
    checkpoint_key VARCHAR NOT NULL,
    payload JSON NOT NULL,
    commit_seq BIGINT NOT NULL,
    completed_at TIMESTAMP NOT NULL,
    PRIMARY KEY (run_id, checkpoint_key)
);

CREATE TABLE IF NOT EXISTS stage_items (
    run_id VARCHAR NOT NULL,
    stage VARCHAR NOT NULL,
    item_id VARCHAR NOT NULL,
    input_sha256 VARCHAR NOT NULL,
    payload JSON NOT NULL,
    status VARCHAR NOT NULL,
    commit_seq BIGINT NOT NULL,
    PRIMARY KEY (run_id, stage, item_id)
);

CREATE TABLE IF NOT EXISTS agent_receipts (
    run_id VARCHAR NOT NULL,
    stage VARCHAR NOT NULL,
    item_id VARCHAR NOT NULL,
    input_sha256 VARCHAR NOT NULL,
    payload_sha256 VARCHAR NOT NULL,
    payload JSON NOT NULL,
    commit_seq BIGINT NOT NULL,
    committed_at TIMESTAMP NOT NULL DEFAULT current_timestamp,
    PRIMARY KEY (run_id, stage, item_id)
);
