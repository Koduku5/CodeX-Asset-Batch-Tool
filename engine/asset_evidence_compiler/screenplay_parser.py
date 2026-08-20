from __future__ import annotations

import hashlib
import re
import stat
import zipfile
from collections import Counter, defaultdict
from dataclasses import asdict, dataclass
from pathlib import Path, PurePosixPath
from typing import Any, Iterable

from .short_drama_grammar import (
    compile_action_line,
    compile_bracket_annotation,
    compile_stage_direction,
    is_scene_card_number,
    parse_declared_cast,
    parse_dialogue,
    parse_scene_heading,
)


_EPISODE_HEADING = re.compile(
    r"^(?:#{1,6}\s+)?第\s*(?P<number>[0-9零〇一二两三四五六七八九十百]+)\s*集"
    r"(?P<suffix>.*)$"
)
_MARKDOWN_TITLE = re.compile(r"^#\s+(?!#)(?P<title>.+?)\s*$")
_EPISODE_END_SUFFIX = re.compile(r"^\s*[（(]?\s*(?:完|结束|终)\s*[）)]?\s*[。.!！]?$", re.I)
_MAX_SOURCE_BYTES = 200 * 1024 * 1024
_MAX_DOCX_ENTRIES = 20_000
_MAX_DOCX_MEMBER_BYTES = 256 * 1024 * 1024
_MAX_DOCX_UNCOMPRESSED_BYTES = 512 * 1024 * 1024
_MAX_DOCX_COMPRESSION_RATIO = 500
_MAX_EPISODES = 10_000
_MAX_LOGICAL_LINES = 500_000
_MAX_TEXT_CHARACTERS = 50_000_000


@dataclass(frozen=True, slots=True)
class SourceLine:
    text: str
    source_paragraph_index: int
    logical_line_index: int


@dataclass(frozen=True, slots=True)
class ScreenplayBlock:
    block_id: str
    episode: int
    scene_id: str
    ordinal: int
    block_type: str
    raw_text: str
    source_text: str
    source_paragraph_index: int
    logical_line_index: int
    speaker: str | None = None
    speaker_cue: str | None = None
    performance_cue: str | None = None
    delivery_mode: str | None = None
    stage_marker: str | None = None
    direction_text: str | None = None
    direction_tags: tuple[str, ...] = ()
    visibility_semantics: str | None = None
    visual_change_candidate: bool = False
    semantic_source_start: int = 0
    semantic_source_end: int | None = None


@dataclass(frozen=True, slots=True)
class ScreenplayScene:
    scene_id: str
    episode: int
    ordinal: int
    heading: str
    heading_profile: str
    location: str | None
    time: str | None
    interior_exterior: str | None
    declared_episode: int | None
    declared_scene: int | None
    declared_cast: tuple[str, ...]
    blocks: tuple[ScreenplayBlock, ...]

    @property
    def character_count(self) -> int:
        return sum(len(block.source_text) for block in self.blocks)


@dataclass(frozen=True, slots=True)
class ScreenplayEpisode:
    # `episode` is the unique, continuous execution number used by every
    # downstream identifier.  The source-declared number is immutable audit
    # provenance and may be duplicated, missing or out of order.
    episode: int
    declared_episode: int
    declared_occurrence: int
    source_heading_paragraph_index: int | None
    renumbered: bool
    numbering_reasons: tuple[str, ...]
    source_name: str
    title: str
    scenes: tuple[ScreenplayScene, ...]


@dataclass(frozen=True, slots=True)
class ScreenplayDocument:
    title: str
    source_sha256: str
    source_path: str
    source_format: str
    front_matter: tuple[SourceLine, ...]
    warnings: tuple[str, ...]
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
    structure_hints: tuple[dict[str, Any], ...]
    block_metadata: tuple[dict[str, Any], ...]
    scene_metadata: tuple[dict[str, Any], ...]


@dataclass(frozen=True, slots=True)
class _EpisodeSection:
    execution_episode: int
    declared_episode: int
    declared_occurrence: int
    source_heading_paragraph_index: int | None
    title: str
    numbering_reasons: tuple[str, ...]
    lines: list[SourceLine]


def _chinese_number(value: str) -> int:
    if value.isdigit():
        return int(value)
    digits = {
        "零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "三": 3,
        "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9,
    }
    units = {"十": 10, "百": 100}
    if not any(char in units for char in value):
        return int("".join(str(digits[char]) for char in value))
    total = 0
    current = 0
    for char in value:
        if char in digits:
            current = digits[char]
        elif char in units:
            total += (current or 1) * units[char]
            current = 0
        else:
            raise ValueError(f"Unrecognized episode number: {value}")
    return total + current


def _logical_lines(values: Iterable[tuple[int, str]]) -> list[SourceLine]:
    result: list[SourceLine] = []
    character_count = 0
    for paragraph_index, text in values:
        for logical_index, raw_line in enumerate(text.splitlines(), 1):
            line = raw_line.strip()
            if line:
                character_count += len(line)
                if len(result) >= _MAX_LOGICAL_LINES:
                    raise ValueError(f"Screenplay exceeds {_MAX_LOGICAL_LINES} logical lines")
                if character_count > _MAX_TEXT_CHARACTERS:
                    raise ValueError(f"Screenplay exceeds {_MAX_TEXT_CHARACTERS} text characters")
                result.append(SourceLine(line, paragraph_index, logical_index))
    return result


def _read_text_source(path: Path) -> tuple[list[SourceLine], bytes]:
    size = path.stat().st_size
    if size <= 0 or size > _MAX_SOURCE_BYTES:
        raise ValueError(f"Screenplay is empty or exceeds 200 MiB: {path.name}")
    raw = path.read_bytes()
    text = None
    for encoding in ("utf-8-sig", "utf-16", "gb18030"):
        try:
            candidate = raw.decode(encoding, errors="strict")
        except UnicodeDecodeError:
            continue
        if "\x00" not in candidate:
            text = candidate
            break
    if text is None:
        raise ValueError(f"Unable to decode screenplay: {path.name}")
    return _logical_lines(enumerate(text.splitlines(), 1)), raw


def _textbox_lines(element: object) -> list[str]:
    from docx.oxml.ns import qn

    result: list[str] = []
    for textbox in element.iter(qn("w:txbxContent")):
        for paragraph in textbox.iter(qn("w:p")):
            text = "".join(node.text or "" for node in paragraph.iter(qn("w:t")))
            if text.strip():
                result.append(text)
    return result


def _validate_docx_container(path: Path) -> None:
    size = path.stat().st_size
    if size <= 0 or size > _MAX_SOURCE_BYTES:
        raise ValueError(f"DOCX is empty or exceeds 200 MiB: {path.name}")
    try:
        with zipfile.ZipFile(path) as archive:
            entries = archive.infolist()
            if not entries or len(entries) > _MAX_DOCX_ENTRIES:
                raise ValueError(f"DOCX entry count is invalid: {path.name}")
            names: set[str] = set()
            total_size = 0
            for info in entries:
                normalized = info.filename.replace("\\", "/")
                member = PurePosixPath(normalized)
                if (
                    not normalized
                    or member.is_absolute()
                    or ".." in member.parts
                    or normalized in names
                    or info.flag_bits & 0x1
                    or stat.S_IFMT(info.external_attr >> 16) == stat.S_IFLNK
                ):
                    raise ValueError(f"DOCX contains unsafe entries: {path.name}")
                names.add(normalized)
                if info.is_dir():
                    continue
                if info.file_size < 0 or info.file_size > _MAX_DOCX_MEMBER_BYTES:
                    raise ValueError(f"DOCX member exceeds 256 MiB: {path.name}")
                total_size += info.file_size
                if total_size > _MAX_DOCX_UNCOMPRESSED_BYTES:
                    raise ValueError(f"DOCX expands beyond 512 MiB: {path.name}")
                if info.file_size and (
                    info.compress_size <= 0
                    or info.file_size / info.compress_size > _MAX_DOCX_COMPRESSION_RATIO
                ):
                    raise ValueError(f"DOCX compression ratio is unsafe: {path.name}")
            if "[Content_Types].xml" not in names or "word/document.xml" not in names:
                raise ValueError(f"DOCX is missing required members: {path.name}")
    except zipfile.BadZipFile as exc:
        raise ValueError(f"Invalid DOCX container: {path.name}") from exc


def _read_docx_source(path: Path) -> tuple[list[SourceLine], bytes]:
    from docx import Document
    from docx.table import Table

    _validate_docx_container(path)
    raw = path.read_bytes()
    document = Document(path)
    paragraphs: list[tuple[int, str]] = []
    source_index = 0
    for block in document.iter_inner_content():
        if isinstance(block, Table):
            for row in block.rows:
                seen_cells: set[int] = set()
                for cell in row.cells:
                    cell_id = id(cell._tc)
                    if cell_id in seen_cells:
                        continue
                    seen_cells.add(cell_id)
                    source_index += 1
                    paragraphs.append((source_index, cell.text))
                    for text in _textbox_lines(cell._tc):
                        source_index += 1
                        paragraphs.append((source_index, text))
        else:
            source_index += 1
            paragraphs.append((source_index, block.text))
            for text in _textbox_lines(block._element):
                source_index += 1
                paragraphs.append((source_index, text))
    return _logical_lines(paragraphs), raw


def _read_source(path: Path) -> tuple[list[SourceLine], bytes, str]:
    suffix = path.suffix.casefold()
    if suffix == ".docx":
        lines, raw = _read_docx_source(path)
        return lines, raw, "docx"
    if suffix in {".md", ".markdown", ".txt"}:
        lines, raw = _read_text_source(path)
        return lines, raw, suffix.lstrip(".")
    raise ValueError(f"Unsupported screenplay format: {path.suffix}")


def _episode_sections(
    lines: list[SourceLine],
) -> tuple[list[SourceLine], list[_EpisodeSection], list[str]]:
    starts: list[tuple[int, int, str, SourceLine]] = []
    for index, line in enumerate(lines):
        match = _EPISODE_HEADING.match(line.text)
        if not match:
            continue
        # "第N集（完）" closes the current episode; it is not a second start.
        if _EPISODE_END_SUFFIX.fullmatch(match.group("suffix")):
            continue
        number = _chinese_number(match.group("number"))
        if number < 1:
            raise ValueError(f"Episode number must be positive: {number}")
        suffix = match.group("suffix").strip().lstrip("：:、.-— ")
        title = suffix or f"第{number}集"
        starts.append((index, number, title, line))
    if not starts:
        return [], [
            _EpisodeSection(
                execution_episode=1,
                declared_episode=1,
                declared_occurrence=1,
                source_heading_paragraph_index=None,
                title="第1集",
                numbering_reasons=("implicit_single_episode",),
                lines=lines,
            )
        ], []

    if len(starts) > _MAX_EPISODES:
        raise ValueError(f"Screenplay exceeds {_MAX_EPISODES} episodes")

    numbers = [number for _, number, _, _ in starts]
    counts = Counter(numbers)
    duplicates = sorted(number for number, count in counts.items() if count > 1)
    warnings: list[str] = []
    expected = set(range(min(numbers), max(numbers) + 1))
    missing = sorted(expected - set(numbers))
    if duplicates:
        warnings.append(
            "Duplicate declared episode numbers retained and renumbered by source order: "
            + ", ".join(map(str, duplicates))
        )
    if missing:
        warnings.append(
            "Missing declared episode numbers normalized by source order: "
            + ", ".join(map(str, missing))
        )

    first_declared = numbers[0]
    execution_numbers = [first_declared + position for position in range(len(starts))]
    if any(left >= right for left, right in zip(numbers, numbers[1:])):
        warnings.append("Non-increasing declared episode order normalized by source order")
    if numbers != execution_numbers:
        warnings.append(
            f"Execution episode numbers are continuous from {first_declared}; "
            "see episodeNumbering for the source mapping"
        )

    front_matter = lines[: starts[0][0]]
    sections: list[_EpisodeSection] = []
    occurrences: defaultdict[int, int] = defaultdict(int)
    for position, (start, declared, title, heading_line) in enumerate(starts):
        end = starts[position + 1][0] if position + 1 < len(starts) else len(lines)
        execution = execution_numbers[position]
        occurrences[declared] += 1
        reasons: list[str] = []
        if counts[declared] > 1:
            reasons.append("duplicate_declared_episode")
        if execution != declared:
            reasons.append("source_order_sequence_normalization")
        sections.append(
            _EpisodeSection(
                execution_episode=execution,
                declared_episode=declared,
                declared_occurrence=occurrences[declared],
                source_heading_paragraph_index=heading_line.source_paragraph_index,
                title=title,
                numbering_reasons=tuple(reasons),
                lines=lines[start + 1:end],
            )
        )
    return front_matter, sections, warnings


def _provisional_block(
    line: SourceLine,
    *,
    block_type: str,
    raw_text: str | None = None,
    speaker: str | None = None,
    speaker_cue: str | None = None,
    performance_cue: str | None = None,
    delivery_mode: str | None = None,
    stage: dict[str, Any] | None = None,
) -> ScreenplayBlock:
    return ScreenplayBlock(
        block_id="",
        episode=0,
        scene_id="",
        ordinal=0,
        block_type=block_type,
        raw_text=line.text if raw_text is None else raw_text,
        source_text=line.text,
        source_paragraph_index=line.source_paragraph_index,
        logical_line_index=line.logical_line_index,
        speaker=speaker,
        speaker_cue=speaker_cue,
        performance_cue=performance_cue,
        delivery_mode=delivery_mode,
        stage_marker=stage["marker"] if stage else None,
        direction_text=stage["directionText"] if stage else None,
        direction_tags=tuple(stage["directionTags"]) if stage else (),
        visibility_semantics=stage["visibilitySemantics"] if stage else None,
        visual_change_candidate=bool(stage and stage["visualChangeCandidate"]),
        semantic_source_start=int(stage.get("semanticSourceStart", 0)) if stage else 0,
        semantic_source_end=(
            int(stage["semanticSourceEnd"])
            if stage and stage.get("semanticSourceEnd") is not None
            else len(line.text)
        ),
    )


def _content_block(line: SourceLine) -> ScreenplayBlock:
    episode_marker = _EPISODE_HEADING.match(line.text)
    if episode_marker and _EPISODE_END_SUFFIX.fullmatch(episode_marker.group("suffix")):
        return _provisional_block(line, block_type="episode_end")

    declared_cast = parse_declared_cast(line.text)
    if declared_cast is not None:
        return _provisional_block(line, block_type="scene_cast")

    stage = compile_stage_direction(line.text)
    if stage:
        embedded = stage["embeddedDialogue"]
        return _provisional_block(
            line,
            block_type="stage_direction",
            speaker=embedded["speaker"] if embedded else None,
            speaker_cue=embedded["speakerCue"] if embedded else None,
            performance_cue=embedded["performanceCue"] if embedded else None,
            delivery_mode=embedded["deliveryMode"] if embedded else None,
            stage=stage,
        )

    bracket = compile_bracket_annotation(line.text)
    if bracket:
        return _provisional_block(line, block_type="bracket_annotation", stage=bracket)

    dialogue = parse_dialogue(line.text)
    if dialogue:
        visibility = (
            "direct_visual_candidate"
            if dialogue["deliveryMode"] == "in_scene"
            else "audio_only"
        )
        return _provisional_block(
            line,
            block_type="dialogue" if dialogue["deliveryMode"] == "in_scene" else "voice_dialogue",
            raw_text=dialogue["dialogueText"],
            speaker=dialogue["speaker"],
            speaker_cue=dialogue["speakerCue"],
            performance_cue=dialogue["performanceCue"],
            delivery_mode=dialogue["deliveryMode"],
            stage={
                "marker": None,
                "directionText": dialogue["dialogueText"],
                "semanticSourceStart": dialogue["semanticSourceStart"],
                "semanticSourceEnd": dialogue["semanticSourceEnd"],
                "directionTags": [],
                "visibilitySemantics": visibility,
                "visualChangeCandidate": False,
            },
        )
    return _provisional_block(
        line,
        block_type="action",
        stage=compile_action_line(line.text),
    )


def _parse_episode(section: _EpisodeSection, *, source_name: str) -> ScreenplayEpisode:
    number = section.execution_episode
    lines = section.lines
    scenes: list[ScreenplayScene] = []
    preamble: list[SourceLine] = []
    current_info: dict[str, Any] | None = None
    current_blocks: list[ScreenplayBlock] = []
    current_cast: list[str] = []

    def append_line(line: SourceLine) -> None:
        block = _content_block(line)
        current_blocks.append(block)
        if block.block_type == "scene_cast":
            current_cast.extend(parse_declared_cast(line.text) or [])

    def flush_scene() -> None:
        nonlocal current_info, current_blocks, current_cast
        if current_info is None:
            return
        scene_ordinal = len(scenes) + 1
        scene_id = f"EP{number:03d}-S{scene_ordinal:03d}"
        rebuilt = tuple(
            ScreenplayBlock(
                block_id=f"{scene_id}-B{ordinal:04d}",
                episode=number,
                scene_id=scene_id,
                ordinal=ordinal,
                block_type=block.block_type,
                raw_text=block.raw_text,
                source_text=block.source_text,
                source_paragraph_index=block.source_paragraph_index,
                logical_line_index=block.logical_line_index,
                speaker=block.speaker,
                speaker_cue=block.speaker_cue,
                performance_cue=block.performance_cue,
                delivery_mode=block.delivery_mode,
                stage_marker=block.stage_marker,
                direction_text=block.direction_text,
                direction_tags=block.direction_tags,
                visibility_semantics=block.visibility_semantics,
                visual_change_candidate=block.visual_change_candidate,
                semantic_source_start=block.semantic_source_start,
                semantic_source_end=block.semantic_source_end,
            )
            for ordinal, block in enumerate(current_blocks, 1)
        )
        scenes.append(
            ScreenplayScene(
                scene_id=scene_id,
                episode=number,
                ordinal=scene_ordinal,
                heading=current_info["heading"],
                heading_profile=current_info["profile"],
                location=current_info.get("location"),
                time=current_info.get("time"),
                interior_exterior=current_info.get("interiorExterior"),
                declared_episode=current_info.get("declaredEpisode"),
                declared_scene=current_info.get("declaredScene"),
                declared_cast=tuple(dict.fromkeys(current_cast)),
                blocks=rebuilt,
            )
        )
        current_info = None
        current_blocks = []
        current_cast = []

    def start_scene(info: dict[str, Any], heading_lines: list[SourceLine]) -> None:
        nonlocal current_info, current_blocks, current_cast, preamble
        flush_scene()
        current_info = info
        current_blocks = []
        current_cast = []
        for line in preamble:
            # Text before the first recognized heading may be an unrecognized
            # compact slugline followed by real performed content.  Preserve its
            # normal semantic classification instead of downgrading everything
            # to non-visual preamble.
            append_line(line)
        preamble = []
        for line in heading_lines:
            current_blocks.append(_provisional_block(line, block_type="scene_heading"))

    index = 0
    while index < len(lines):
        line = lines[index]
        card_number = is_scene_card_number(line.text)
        if card_number is not None and index + 1 < len(lines):
            next_line = lines[index + 1]
            info = parse_scene_heading(next_line.text, pending_scene_number=card_number)
            if info and info["profile"] == "scene_card":
                start_scene(info, [line, next_line])
                index += 2
                continue
        info = parse_scene_heading(line.text)
        if info:
            start_scene(info, [line])
        elif current_info is None:
            preamble.append(line)
        else:
            append_line(line)
        index += 1

    if current_info is None:
        current_info = {
            "profile": "implicit_scene",
            "heading": "未标明场景",
            "location": None,
            "time": None,
            "interiorExterior": None,
            "declaredScene": None,
        }
        for line in preamble:
            append_line(line)
        preamble = []
    flush_scene()
    return ScreenplayEpisode(
        episode=number,
        declared_episode=section.declared_episode,
        declared_occurrence=section.declared_occurrence,
        source_heading_paragraph_index=section.source_heading_paragraph_index,
        renumbered=number != section.declared_episode,
        numbering_reasons=section.numbering_reasons,
        source_name=source_name,
        title=section.title,
        scenes=tuple(scenes),
    )


def parse_screenplay(path: str | Path) -> ScreenplayDocument:
    source_path = Path(path)
    lines, raw, source_format = _read_source(source_path)
    if not lines:
        raise ValueError("Screenplay contains no readable text")
    front_matter, sections, warnings = _episode_sections(lines)
    if not sections:
        raise ValueError("No episodes were parsed")

    title = source_path.stem
    for line in front_matter:
        title_match = _MARKDOWN_TITLE.match(line.text)
        if title_match:
            title = title_match.group("title").strip().strip("《》")
            break
    episodes = tuple(
        _parse_episode(section, source_name=source_path.name)
        for section in sections
    )
    return ScreenplayDocument(
        title=title,
        source_sha256=hashlib.sha256(raw).hexdigest(),
        source_path=str(source_path.resolve()),
        source_format=source_format,
        front_matter=tuple(front_matter),
        warnings=tuple(warnings),
        episodes=episodes,
    )


def parse_screenplay_markdown(path: str | Path) -> ScreenplayDocument:
    """Compatibility alias; the new compiler now accepts DOCX/TXT/Markdown."""

    return parse_screenplay(path)


def _block_metadata(block: ScreenplayBlock) -> dict[str, Any]:
    value = asdict(block)
    value["direction_tags"] = list(block.direction_tags)
    return value


def _block_hint(block: ScreenplayBlock, packet_ordinal: int, scene: ScreenplayScene) -> dict[str, Any] | None:
    hint: dict[str, Any] = {"b": packet_ordinal, "k": block.block_type}
    if block.block_type in {"stage_direction", "bracket_annotation"}:
        hint.update({
            "v": block.visibility_semantics,
            "t": list(block.direction_tags),
            "m": block.stage_marker,
        })
        if block.delivery_mode and block.delivery_mode != "in_scene":
            hint["d"] = block.delivery_mode
        if block.visual_change_candidate:
            hint["form"] = "unresolved"
    elif block.block_type == "voice_dialogue":
        hint.update({"v": "audio_only", "d": block.delivery_mode})
    elif block.block_type == "scene_heading":
        hint.update({
            "profile": scene.heading_profile,
            "location": scene.location,
            "time": scene.time,
            "space": scene.interior_exterior,
        })
    elif block.block_type == "scene_cast":
        hint.update({"v": "declared_not_visible", "cast": list(scene.declared_cast)})
    elif block.block_type in {"episode_preamble", "episode_end"}:
        hint["v"] = "structural_not_appearance"
    else:
        return None
    return {key: value for key, value in hint.items() if value is not None and value != []}


def episode_numbering(document: ScreenplayDocument) -> list[dict[str, object]]:
    """Project the parser's deterministic episode numbering audit."""

    return [
        {
            "executionEpisode": episode.episode,
            "declaredEpisode": episode.declared_episode,
            "declaredOccurrence": episode.declared_occurrence,
            "sourceHeadingParagraphIndex": episode.source_heading_paragraph_index,
            "sourceName": episode.source_name,
            "title": episode.title,
            "renumbered": episode.renumbered,
            "reasons": list(episode.numbering_reasons),
        }
        for episode in document.episodes
    ]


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
            scene_by_id = {scene.scene_id: scene for scene in current}
            blocks = [block for scene in current for block in scene.blocks]
            rendered_lines = [f"[{block.block_id}]{block.source_text}" for block in blocks]
            hints = tuple(
                hint
                for ordinal, block in enumerate(blocks, 1)
                if (hint := _block_hint(block, ordinal, scene_by_id[block.scene_id])) is not None
            )
            packets.append(
                ScenePacket(
                    packet_id=packet_id,
                    episode=episode.episode,
                    scene_ids=tuple(scene.scene_id for scene in current),
                    block_ids=tuple(block.block_id for block in blocks),
                    character_count=current_characters,
                    text="\n".join(rendered_lines),
                    structure_hints=hints,
                    block_metadata=tuple(_block_metadata(block) for block in blocks),
                    scene_metadata=tuple({
                        "scene_id": scene.scene_id,
                        "ordinal": scene.ordinal,
                        "heading": scene.heading,
                        "heading_profile": scene.heading_profile,
                        "location": scene.location,
                        "time": scene.time,
                        "interior_exterior": scene.interior_exterior,
                        "declared_episode": scene.declared_episode,
                        "declared_scene": scene.declared_scene,
                        "declared_cast": list(scene.declared_cast),
                    } for scene in current),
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
