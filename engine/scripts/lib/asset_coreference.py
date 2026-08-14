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
from asset_coreference_resolution import (  # noqa: F401
    build_formal_assets,
    character_appearance_statistics,
)
from asset_coreference_retrieval import (  # noqa: F401
    CoreferenceArtifacts,
    build_case_packages,
    prepare_coreference_artifacts,
    retrieve_pairs,
)

__all__ = [name for name in globals() if not name.startswith("_")]
