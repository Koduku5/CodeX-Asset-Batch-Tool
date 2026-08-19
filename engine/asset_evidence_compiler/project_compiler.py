from __future__ import annotations

import hashlib
import json
import os
import re
from collections import Counter, defaultdict
from dataclasses import dataclass, replace
from pathlib import Path

from .screenplay_parser import (
    ScenePacket,
    ScreenplayBlock,
    ScreenplayDocument,
    ScreenplayEpisode,
    ScreenplayScene,
    build_scene_packets,
    parse_screenplay,
)


SOURCE_SUFFIXES = {".docx", ".md", ".markdown", ".txt"}
MAX_SOURCE_FILES = 1_000
MAX_SOURCE_FILE_BYTES = 200 * 1024 * 1024
MAX_TOTAL_SOURCE_BYTES = 1024 * 1024 * 1024


@dataclass(frozen=True, slots=True)
class ProjectCompilation:
    document: ScreenplayDocument
    packets: tuple[ScenePacket, ...]
    source_manifest: tuple[dict[str, object], ...]


def _natural_key(path: Path) -> list[object]:
    return [
        int(part) if part.isdigit() else part.casefold()
        for part in re.split(r"(\d+)", path.name)
    ]


def discover_project_sources(project_root: str | Path) -> tuple[Path, list[Path]]:
    project = Path(project_root).expanduser().resolve()
    if not project.is_dir() or project.is_symlink():
        raise ValueError("Project root must be an ordinary directory")
    source_root = project / "剧本"
    if not source_root.is_dir() or source_root.is_symlink():
        raise ValueError("Project is missing an ordinary 剧本 directory")
    canonical_source_root = source_root.resolve()
    sources: list[Path] = []
    total_bytes = 0
    for path in source_root.iterdir():
        if path.name.startswith("~$") or path.suffix.casefold() not in SOURCE_SUFFIXES:
            continue
        if not path.is_file() or path.is_symlink():
            continue
        resolved = path.resolve()
        if resolved.parent != canonical_source_root:
            raise ValueError(f"Screenplay source escapes 剧本: {path.name}")
        size = resolved.stat().st_size
        if size <= 0 or size > MAX_SOURCE_FILE_BYTES:
            raise ValueError(f"Screenplay source is empty or exceeds 200 MiB: {path.name}")
        total_bytes += size
        if total_bytes > MAX_TOTAL_SOURCE_BYTES:
            raise ValueError("Screenplay sources exceed 1 GiB")
        sources.append(resolved)
        if len(sources) > MAX_SOURCE_FILES:
            raise ValueError(f"Screenplay source count exceeds {MAX_SOURCE_FILES}")
    sources.sort(key=_natural_key)
    if not sources:
        raise ValueError("剧本 contains no readable DOCX/Markdown/TXT source")
    return project, sources


def _stable_source_record(path: Path) -> dict[str, object]:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        before = os.fstat(handle.fileno())
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
        after_handle = os.fstat(handle.fileno())
    after_path = path.stat()
    identity = ("st_size", "st_mtime_ns", "st_dev", "st_ino")
    if any(
        getattr(before, key, None) != getattr(after_handle, key, None)
        or getattr(before, key, None) != getattr(after_path, key, None)
        for key in identity
    ):
        raise ValueError(f"Screenplay changed while being read: {path.name}")
    return {"name": path.name, "size": before.st_size, "sha256": digest.hexdigest()}


def _combined_source_sha256(records: list[dict[str, object]]) -> str:
    payload = json.dumps(
        records,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def _rebase_episode(
    episode: ScreenplayEpisode,
    *,
    execution_episode: int,
    declared_occurrence: int,
    duplicate_declared: bool,
) -> ScreenplayEpisode:
    scenes: list[ScreenplayScene] = []
    for scene in episode.scenes:
        scene_id = f"EP{execution_episode:03d}-S{scene.ordinal:03d}"
        blocks = tuple(
            replace(
                block,
                block_id=f"{scene_id}-B{block.ordinal:04d}",
                episode=execution_episode,
                scene_id=scene_id,
            )
            for block in scene.blocks
        )
        scenes.append(replace(
            scene,
            scene_id=scene_id,
            episode=execution_episode,
            blocks=blocks,
        ))
    reasons = list(episode.numbering_reasons)
    if duplicate_declared and "duplicate_declared_episode" not in reasons:
        reasons.append("duplicate_declared_episode")
    if execution_episode != episode.declared_episode \
            and "source_order_sequence_normalization" not in reasons:
        reasons.append("source_order_sequence_normalization")
    return replace(
        episode,
        episode=execution_episode,
        declared_occurrence=declared_occurrence,
        renumbered=execution_episode != episode.declared_episode,
        numbering_reasons=tuple(reasons),
        scenes=tuple(scenes),
    )


def compile_project(
    project_root: str | Path,
    *,
    max_packet_characters: int = 8_000,
) -> ProjectCompilation:
    project, sources = discover_project_sources(project_root)
    before_manifest = [_stable_source_record(path) for path in sources]
    documents = [parse_screenplay(path) for path in sources]
    after_manifest = [_stable_source_record(path) for path in sources]
    if before_manifest != after_manifest:
        raise ValueError("Screenplay sources changed during deterministic compilation")

    physical_episodes = [episode for document in documents for episode in document.episodes]
    if not physical_episodes:
        raise ValueError("No episodes were compiled")
    first_execution = physical_episodes[0].episode
    declared_counts = Counter(episode.declared_episode for episode in physical_episodes)
    occurrences: defaultdict[int, int] = defaultdict(int)
    episodes: list[ScreenplayEpisode] = []
    for index, episode in enumerate(physical_episodes):
        occurrences[episode.declared_episode] += 1
        episodes.append(_rebase_episode(
            episode,
            execution_episode=first_execution + index,
            declared_occurrence=occurrences[episode.declared_episode],
            duplicate_declared=declared_counts[episode.declared_episode] > 1,
        ))

    warnings = tuple(
        f"{document.source_path}: {warning}"
        for document in documents
        for warning in document.warnings
    )
    source_sha256 = _combined_source_sha256(before_manifest)
    aggregate = ScreenplayDocument(
        title=documents[0].title if len(documents) == 1 else project.name,
        source_sha256=source_sha256,
        source_path=str((project / "剧本").resolve()),
        source_format=documents[0].source_format if len(documents) == 1 else "project",
        front_matter=tuple(line for document in documents for line in document.front_matter),
        warnings=warnings,
        episodes=tuple(episodes),
    )
    return ProjectCompilation(
        document=aggregate,
        packets=tuple(build_scene_packets(
            aggregate,
            max_characters=max_packet_characters,
        )),
        source_manifest=tuple(before_manifest),
    )


__all__ = [
    "ProjectCompilation",
    "compile_project",
    "discover_project_sources",
]
