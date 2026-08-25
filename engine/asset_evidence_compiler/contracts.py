from __future__ import annotations

from dataclasses import dataclass, field
from enum import StrEnum
from typing import Any


class PresenceMode(StrEnum):
    DIRECT = "direct"
    CLEAR_MEDIA = "clear_media"
    VOICE_ONLY = "voice_only"
    MENTIONED = "mentioned"


class VisibilityClass(StrEnum):
    """Identity participation versus downstream production eligibility."""

    VISUAL_CANDIDATE = "visual_candidate"
    REFERENCE_ONLY = "reference_only"


class PairTerminalState(StrEnum):
    HARD_SAME = "HARD_SAME"
    HARD_DIFFERENT = "HARD_DIFFERENT"
    AUTO_SAME = "AUTO_SAME"
    AUTO_DIFFERENT = "AUTO_DIFFERENT"
    AMBIGUOUS = "AMBIGUOUS"
    RELATED_ONLY = "RELATED_ONLY"
    INCOMPATIBLE_DOMAIN = "INCOMPATIBLE_DOMAIN"


class ConstraintKind(StrEnum):
    MUST_LINK = "MUST_LINK"
    CANNOT_LINK = "CANNOT_LINK"


@dataclass(frozen=True, slots=True)
class LocalSubjectRecord:
    subject_id: str
    packet_id: str
    episode: int
    scene_id: str
    domain: str
    surface: str
    aliases: tuple[str, ...] = ()
    identity_anchors: tuple[str, ...] = ()
    relation_anchors: tuple[str, ...] = ()
    evidence_block_ids: tuple[str, ...] = ()
    source_category: str | None = None
    attributes: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class AppearanceRecord:
    appearance_id: str
    subject_id: str
    episode: int
    scene_id: str
    order_in_episode: int
    presence_mode: PresenceMode
    requires_independent_reference: bool
    visual_facts: tuple[str, ...] = ()
    evidence_block_ids: tuple[str, ...] = ()

    @property
    def can_produce_asset(self) -> bool:
        """Whether an appearance may continue to downstream qualification.

        Evidence observation deliberately does not decide independent
        production eligibility.  Direct visual presence is therefore enough
        to keep the record alive; production later decides include/exclude.
        """
        return self.presence_mode in {
            PresenceMode.DIRECT,
            PresenceMode.CLEAR_MEDIA,
        }


@dataclass(frozen=True, slots=True)
class HardConstraint:
    left_id: str
    right_id: str
    kind: ConstraintKind
    reason: str
    evidence_block_ids: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class PairFeatures:
    left_id: str
    right_id: str
    domain: str
    normalized_surface_left: str
    normalized_surface_right: str
    exact_surface: bool
    alias_overlap: int
    identity_anchor_overlap: int
    relation_anchor_overlap: int
    rapidfuzz_ratio: float
    rapidfuzz_wratio: float
    rapidfuzz_partial_ratio: float
    jaro_winkler: float
    common_suffix_length: int
    same_scene: bool
    episode_distance: int
