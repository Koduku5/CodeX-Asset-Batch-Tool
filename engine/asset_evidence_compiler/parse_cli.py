from __future__ import annotations

import argparse
import json
from dataclasses import asdict
from pathlib import Path

from .clause_evidence import compile_packet_semantics
from .observation_delta_v3 import observation_delta_v3_schema
from .observation_delta_v3_prompt import build_observation_delta_v3_prompt
from .observation_input import build_deterministic_ledger
from .rule_snapshot import snapshot_rule_sources
from .screenplay_parser import build_scene_packets, parse_screenplay


def _episode_numbering(document) -> list[dict[str, object]]:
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


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("screenplay", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--max-characters", type=int, default=8_000)
    parser.add_argument("--skills-root", type=Path)
    arguments = parser.parse_args()

    document = parse_screenplay(arguments.screenplay)
    packets = build_scene_packets(document, max_characters=arguments.max_characters)
    arguments.output.mkdir(parents=True, exist_ok=True)
    packet_directory = arguments.output / "packets"
    prompt_directory = arguments.output / "prompts"
    schema_directory = arguments.output / "schemas"
    packet_directory.mkdir(exist_ok=True)
    prompt_directory.mkdir(exist_ok=True)
    schema_directory.mkdir(exist_ok=True)

    for packet in packets:
        (packet_directory / f"{packet.packet_id}.json").write_text(
            json.dumps(asdict(packet), ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        ledger = build_deterministic_ledger(packet)
        semantic = compile_packet_semantics(
            packet.block_metadata,
            candidate_mentions=ledger["candidateMentions"],
        )
        prompt = build_observation_delta_v3_prompt(
            packet, semantic=semantic, ledger=ledger,
        )
        (prompt_directory / f"{packet.packet_id}.txt").write_text(
            prompt,
            encoding="utf-8",
        )
        (schema_directory / f"{packet.packet_id}.json").write_text(
            json.dumps(
                observation_delta_v3_schema(asdict(packet), semantic),
                ensure_ascii=False,
                indent=2,
            ),
            encoding="utf-8",
        )

    (arguments.output / "source-context.json").write_text(
        json.dumps(
            {
                "schemaVersion": 1,
                "frontMatter": [asdict(line) for line in document.front_matter],
                "warnings": document.warnings,
                "episodeNumbering": _episode_numbering(document),
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )

    manifest = {
        "schemaVersion": 2,
        "observationMode": "evidence_observation",
        "observationContract": "delta_v3",
        "title": document.title,
        "sourcePath": document.source_path,
        "sourceSha256": document.source_sha256,
        "sourceFormat": document.source_format,
        "frontMatterLineCount": len(document.front_matter),
        "warnings": document.warnings,
        "episodeCount": len(document.episodes),
        "episodeNumbering": _episode_numbering(document),
        "sceneCount": sum(len(episode.scenes) for episode in document.episodes),
        "blockCount": len(document.blocks),
        "packetCount": len(packets),
        "maxCharacters": arguments.max_characters,
        "ruleSources": snapshot_rule_sources(arguments.skills_root),
        "packets": [
            {
                "packetId": packet.packet_id,
                "episode": packet.episode,
                "sceneIds": packet.scene_ids,
                "blockIds": packet.block_ids,
                "characterCount": packet.character_count,
            }
            for packet in packets
        ],
    }
    (arguments.output / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    print(json.dumps(manifest, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
