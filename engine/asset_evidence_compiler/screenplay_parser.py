from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from pathlib import Path


_EPISODE_HEADING = re.compile(r"^##\s*第\s*(\d+)\s*集(?:[：:]\s*(.*))?$")
_SCENE_HEADING = re.compile(r"^【(.+)】$")
_DIALOGUE = re.compile(r"^([^：:\n]{1,40})[：:]\s*(.+)$")


@dataclass(frozen=True, slots=True)
class ScreenplayBlock:
    block_id: str
    episode: int
    scene_id: str
    ordinal: int
    block_type: str
    raw_text: str
    speaker: str | None = None


@dataclass(frozen=True, slots=True)
class ScreenplayScene:
    scene_id: str
    episode: int
    ordinal: int
    heading: str
    blocks: tuple[ScreenplayBlock, ...]

    @property
    def character_count(self) -> int:
        return sum(len(block.raw_text) for block in self.blocks)


@dataclass(frozen=True, slots=True)
class ScreenplayEpisode:
    episode: int
    title: str
    scenes: tuple[ScreenplayScene, ...]


@dataclass(frozen=True, slots=True)
class ScreenplayDocument:
    title: str
    source_sha256: str
    episodes: tuple[ScreenplayEpisode, ...]

    @property
    def blocks(self) -> tuple[ScreenplayBlock, ...]:
        return tuple(
            block
            for episode in self.episodes
            for scene in episode.scenes
            for block in scene.blocks
        )


@dataclass(frozen=True, slots=True)
class ScenePacket:
    packet_id: str
    episode: int
    scene_ids: tuple[str, ...]
    block_ids: tuple[str, ...]
    character_count: int
    text: str


def parse_screenplay_markdown(path: str | Path) -> ScreenplayDocument:
    source_path = Path(path)
    raw = source_path.read_text(encoding="utf-8-sig")
    source_sha256 = hashlib.sha256(raw.encode("utf-8")).hexdigest()
    title = source_path.stem
    episodes: list[ScreenplayEpisode] = []
    current_episode_number: int | None = None
    current_episode_title = ""
    scenes: list[ScreenplayScene] = []
    current_scene_heading: str | None = None
    current_blocks: list[ScreenplayBlock] = []

    def flush_scene() -> None:
        nonlocal current_scene_heading, current_blocks
        if current_scene_heading is None:
            return
        if current_episode_number is None:
            raise ValueError("Scene heading appears before an episode heading")
        scene_ordinal = len(scenes) + 1
        scene_id = f"EP{current_episode_number:03d}-S{scene_ordinal:03d}"
        rebuilt: list[ScreenplayBlock] = []
        for ordinal, block in enumerate(current_blocks, 1):
            rebuilt.append(
                ScreenplayBlock(
                    block_id=f"{scene_id}-B{ordinal:04d}",
                    episode=current_episode_number,
                    scene_id=scene_id,
                    ordinal=ordinal,
                    block_type=block.block_type,
                    raw_text=block.raw_text,
                    speaker=block.speaker,
                )
            )
        scenes.append(
            ScreenplayScene(
                scene_id=scene_id,
                episode=current_episode_number,
                ordinal=scene_ordinal,
                heading=current_scene_heading,
                blocks=tuple(rebuilt),
            )
        )
        current_scene_heading = None
        current_blocks = []

    def flush_episode() -> None:
        nonlocal scenes
        flush_scene()
        if current_episode_number is None:
            return
        if not scenes:
            raise ValueError(f"Episode {current_episode_number} has no scenes")
        episodes.append(
            ScreenplayEpisode(
                episode=current_episode_number,
                title=current_episode_title,
                scenes=tuple(scenes),
            )
        )
        scenes = []

    for raw_line in raw.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("# ") and not episodes and current_episode_number is None:
            title = line.removeprefix("# ").strip().strip("《》")
            continue
        episode_match = _EPISODE_HEADING.match(line)
        if episode_match:
            flush_episode()
            current_episode_number = int(episode_match.group(1))
            current_episode_title = (episode_match.group(2) or "").strip()
            continue
        scene_match = _SCENE_HEADING.match(line)
        if scene_match:
            flush_scene()
            current_scene_heading = scene_match.group(1).strip()
            current_blocks = [
                ScreenplayBlock("", 0, "", 0, "scene_heading", current_scene_heading)
            ]
            continue
        if current_scene_heading is None:
            raise ValueError(f"Text appears outside a scene: {line[:80]}")
        dialogue_match = _DIALOGUE.match(line)
        if dialogue_match:
            current_blocks.append(
                ScreenplayBlock(
                    "",
                    0,
                    "",
                    0,
                    "dialogue",
                    dialogue_match.group(2).strip(),
                    dialogue_match.group(1).strip(),
                )
            )
        else:
            current_blocks.append(ScreenplayBlock("", 0, "", 0, "action", line))

    flush_episode()
    if not episodes:
        raise ValueError("No episodes were parsed")
    episode_numbers = [episode.episode for episode in episodes]
    if len(set(episode_numbers)) != len(episode_numbers):
        raise ValueError("Duplicate episode numbers")
    return ScreenplayDocument(title, source_sha256, tuple(episodes))


def build_scene_packets(
    document: ScreenplayDocument,
    *,
    max_characters: int = 8_000,
) -> list[ScenePacket]:
    """Build independent calls from complete scenes, never across episodes."""

    if max_characters <= 0:
        raise ValueError("max_characters must be positive")
    packets: list[ScenePacket] = []
    for episode in document.episodes:
        current: list[ScreenplayScene] = []
        current_characters = 0

        def flush() -> None:
            nonlocal current, current_characters
            if not current:
                return
            packet_ordinal = 1 + sum(1 for packet in packets if packet.episode == episode.episode)
            packet_id = f"EP{episode.episode:03d}-P{packet_ordinal:03d}"
            blocks = [block for scene in current for block in scene.blocks]
            rendered_lines: list[str] = []
            for block in blocks:
                if block.block_type == "scene_heading":
                    rendered_lines.append(f"[{block.block_id}]【{block.raw_text}】")
                elif block.block_type == "dialogue":
                    rendered_lines.append(f"[{block.block_id}]{block.speaker}：{block.raw_text}")
                else:
                    rendered_lines.append(f"[{block.block_id}]{block.raw_text}")
            packets.append(
                ScenePacket(
                    packet_id=packet_id,
                    episode=episode.episode,
                    scene_ids=tuple(scene.scene_id for scene in current),
                    block_ids=tuple(block.block_id for block in blocks),
                    character_count=current_characters,
                    text="\n".join(rendered_lines),
                )
            )
            current = []
            current_characters = 0

        for scene in episode.scenes:
            if current and current_characters + scene.character_count > max_characters:
                flush()
            current.append(scene)
            current_characters += scene.character_count
            if scene.character_count > max_characters:
                # A scene is an atomic semantic boundary. It may exceed the soft
                # budget but is never silently split or truncated.
                flush()
        flush()
    return packets

