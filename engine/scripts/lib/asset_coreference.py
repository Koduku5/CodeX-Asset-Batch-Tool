"""Stable facade for the script-owned asset coreference subsystem."""

from asset_coreference_contracts import (  # noqa: F401
    AssetCoreferenceError,
    COREF_CATEGORIES,
    candidate_analysis_payload,
    load_coreference_rules,
    normalized_text,
    raw_snapshot_sha256,
    raw_blocks,
    validate_candidate_analysis,
    validate_candidate_checkpoint,
    validate_episode_snapshot,
)
from asset_coreference_materialization import (  # noqa: F401
    formal_analyses,
    pending_records,
    world_facts,
)
from asset_coreference_decisions import (  # noqa: F401
    resolved_groups,
    validate_case_decision,
)
from asset_coreference_resolution import build_formal_assets  # noqa: F401
from asset_coreference_retrieval import (  # noqa: F401
    CoreferenceArtifacts,
    build_case_packages,
    prepare_coreference_artifacts,
    retrieve_pairs,
)
from asset_coreference_residual_cases import (  # noqa: F401
    RESIDUAL_CASE_SCHEMA_VERSION,
    ResidualCaseArtifacts,
    affected_case_closure,
    build_residual_case_artifacts,
    combine_replaced_cases_and_decisions,
    residual_case_descriptor,
    residual_case_manifest,
)
from asset_coreference_residual_targeting import (  # noqa: F401
    RESIDUAL_ROUND,
    ResidualTargetArtifacts,
    build_residual_target_artifacts,
)
from asset_coreference_semantic_bridge import (  # noqa: F401
    build_semantic_bridge_packages,
    exact_retrieval_components,
    semantic_bridge_descriptor,
    semantic_bridge_edges,
    semantic_bridge_manifest,
    semantic_alias_claims,
    validate_semantic_bridge_decision,
)

__all__ = [name for name in globals() if not name.startswith("_")]
