from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any


_EPISODE_REFERENCES = (
    "compiler-observation-contract.md",
    "observation-category-ontology.md",
    "characters-extras.md",
    "creatures.md",
    "scenes.md",
    "props.md",
    "observation-mode.md",
)


def _canonical_bytes(path: Path) -> bytes:
    return path.read_bytes().replace(b"\r\n", b"\n")


def _sha256(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def _bundle_hash(entries: list[tuple[str, bytes]]) -> str:
    digest = hashlib.sha256()
    for relative_path, content in entries:
        digest.update(relative_path.encode("utf-8"))
        digest.update(b"\0")
        digest.update(content)
        digest.update(b"\0")
    return digest.hexdigest()


def snapshot_rule_sources(skills_root: str | Path | None = None) -> list[dict[str, Any]]:
    """Capture the exact native Skill and reference bundle used by a run.

    The JavaScript worker independently verifies this same registry before and
    after every model receipt.  Recording it in the Python manifest makes an
    offline run auditable even before any Agent is started.
    """

    root = (
        Path(skills_root)
        if skills_root is not None
        else Path(__file__).resolve().parents[2] / "skills"
    ).resolve()
    registry = json.loads((root / "registry.json").read_text(encoding="utf-8"))
    records = registry.get("skills", {})
    definitions = (
        ("ka-episode-asset-analysis", _EPISODE_REFERENCES),
        ("ka-world-overview-synthesis", ()),
    )
    snapshots: list[dict[str, Any]] = []
    for skill_id, reference_names in definitions:
        record = records.get(skill_id)
        if not isinstance(record, dict):
            raise ValueError(f"Missing native Skill registry record: {skill_id}")
        entry = root / str(record.get("entry", ""))
        if entry.name != "SKILL.md" or not entry.is_file():
            raise ValueError(f"Unsafe native Skill entry: {skill_id}")
        skill_bytes = _canonical_bytes(entry)
        skill_hash = _sha256(skill_bytes)
        if skill_hash != record.get("sha256"):
            raise ValueError(f"Native Skill registry hash mismatch: {skill_id}")
        bundle_entries = [
            (str(entry.relative_to(root)).replace("\\", "/"), skill_bytes),
        ]
        references = []
        for reference_name in reference_names:
            reference = entry.parent / "references" / reference_name
            if not reference.is_file():
                raise ValueError(f"Missing native Skill reference: {skill_id}/{reference_name}")
            content = _canonical_bytes(reference)
            relative = str(reference.relative_to(root)).replace("\\", "/")
            bundle_entries.append((relative, content))
            references.append({
                "path": relative,
                "sha256": _sha256(content),
            })
        snapshots.append({
            "skillId": skill_id,
            "revision": record.get("revision"),
            "entry": str(entry.relative_to(root)).replace("\\", "/"),
            "skillSha256": skill_hash,
            "references": references,
            "bundleSha256": _bundle_hash(bundle_entries),
        })
    return snapshots
