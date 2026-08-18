"""Isolated V3 screenplay-asset reconciliation core.

This module deliberately does not import the legacy coreference implementation
and never writes ``cache/screenplay``.  It is the executable shadow boundary
for validating V3 against a real screenplay before the public asset contract is
changed.
"""

from __future__ import annotations

import hashlib
import json
import re
import shutil
from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


SCHEMA_VERSION = 3
CATEGORIES = ("characters", "creatures", "extras", "scenes", "props")
FACTION_CATEGORIES = {"characters", "creatures", "extras"}
ASSET_PREFIX = {
    "characters": "CHAR", "creatures": "CREATURE", "extras": "CROWD",
    "scenes": "SCENE", "props": "PROP",
}
FACT_KINDS = {
    "identity", "affiliation", "role_status", "relationship",
    "function_capability", "world_rule", "visual_state", "visual_transition",
    "spatial_relation", "negative_constraint",
}
RUN_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$")
HEX_RE = re.compile(r"^[0-9a-f]{64}$")
GENERIC_NAME_RE = re.compile(
    r"^(?:他|她|它|众人|路人|男人|女人|老人|孩子|士兵|守卫|医生|司机|服务员|警察|同事|人群)$"
)
UNSPECIFIED_SETTING = "原文未提供当前候选可用于区分视觉形态的具体外观信息。"


class AssetV3ShadowError(ValueError):
    pass


def _clean(value: object) -> str:
    return value.strip() if isinstance(value, str) else ""


def _normal(value: object) -> str:
    return re.sub(r"\s+", "", _clean(value)).casefold()


def _sha(value: object) -> str:
    return hashlib.sha256(json.dumps(
        value, ensure_ascii=False, sort_keys=True, separators=(",", ":")
    ).encode("utf-8")).hexdigest()


def _read(path: Path) -> object:
    try:
        return json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError) as exc:
        raise AssetV3ShadowError(f"无法读取 V3 shadow 文件：{path.name}") from exc


def _write(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f".{path.name}.tmp")
    try:
        temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        temporary.replace(path)
    finally:
        if temporary.exists():
            temporary.unlink()


def _require_keys(value: object, expected: set[str], label: str) -> dict[str, object]:
    if not isinstance(value, dict) or set(value) != expected:
        raise AssetV3ShadowError(f"{label} 字段必须且只能包含：{'、'.join(sorted(expected))}")
    return value


def _require_nonempty(value: object, label: str) -> str:
    text = _clean(value)
    if not text:
        raise AssetV3ShadowError(f"{label} 必须是非空字符串")
    return text


def _require_identifier(value: object, label: str) -> str:
    text = _require_nonempty(value, label)
    if not re.fullmatch(r"[A-Za-z][A-Za-z0-9_-]{0,119}(?::[A-Za-z][A-Za-z0-9_-]{0,119})?", text):
        raise AssetV3ShadowError(f"{label} 不是安全标识符")
    return text


def _unique_strings(
    value: object,
    label: str,
    allowed: set[str] | None = None,
    *,
    require_nonempty: bool = True,
) -> list[str]:
    if not isinstance(value, list) or (require_nonempty and not value):
        raise AssetV3ShadowError(f"{label} 必须是{'非空' if require_nonempty else ''}数组")
    result = [_require_identifier(item, f"{label}[]") for item in value]
    if len(set(result)) != len(result):
        raise AssetV3ShadowError(f"{label} 不得重复")
    if allowed is not None and not set(result).issubset(allowed):
        raise AssetV3ShadowError(f"{label} 引用了本集不存在的 ID")
    return result


def _name_claims(value: object, label: str, block_ids: set[str]) -> list[dict[str, object]]:
    if not isinstance(value, list) or not value:
        raise AssetV3ShadowError(f"{label} 必须是非空数组")
    results: list[dict[str, object]] = []
    names: set[str] = set()
    for index, item in enumerate(value):
        claim = _require_keys(item, {"name", "role", "evidenceBlockIds"}, f"{label}[{index}]")
        name = _require_nonempty(claim["name"], f"{label}[{index}].name")
        role = _clean(claim["role"])
        if role not in {"primary", "alias"} or (index == 0) != (role == "primary"):
            raise AssetV3ShadowError(f"{label}[{index}].role 必须是首项 primary、其余 alias")
        key = _normal(name)
        if key in names:
            raise AssetV3ShadowError(f"{label} 存在重复称呼")
        names.add(key)
        evidence = _unique_strings(claim["evidenceBlockIds"], f"{label}[{index}].evidenceBlockIds")
        if not set(evidence).issubset(block_ids):
            raise AssetV3ShadowError(f"{label}[{index}] 使用了不存在的原文 blockId")
        results.append({"name": name, "role": role, "evidenceBlockIds": evidence})
    return results


def validate_episode(
    payload: object,
    *,
    source_block_ids: set[str] | None = None,
    expected_source_sha256: str | None = None,
) -> dict[str, object]:
    """Validate the V3 per-episode Agent receipt before it is persisted.

    ``source_block_ids`` is supplied by the runner from the frozen episode
    snapshot.  Keeping it optional makes this pure validator usable in tests,
    but the command-line runner always supplies it.
    """
    data = _require_keys(payload, {
        "schemaVersion", "episode", "sourceSha256", "facts", "subjects",
        "appearances", "exclusions", "coverage",
    }, "单集 V3 回执")
    if data["schemaVersion"] != SCHEMA_VERSION:
        raise AssetV3ShadowError("单集 V3 回执 schemaVersion 必须为 3")
    if type(data["episode"]) is not int or data["episode"] < 1:
        raise AssetV3ShadowError("episode 必须是正整数")
    if not isinstance(data["sourceSha256"], str) or not HEX_RE.fullmatch(data["sourceSha256"]):
        raise AssetV3ShadowError("sourceSha256 必须是原文快照 SHA-256")
    if expected_source_sha256 is not None and data["sourceSha256"] != expected_source_sha256:
        raise AssetV3ShadowError("V3 回执绑定的 sourceSha256 与冻结原文快照不一致")
    declared_blocks = source_block_ids or set()
    if not declared_blocks:
        raise AssetV3ShadowError("V3 写入必须绑定已冻结的单集原文 blockId")
    facts = data["facts"]
    if not isinstance(facts, list):
        raise AssetV3ShadowError("facts 必须是数组")
    fact_ids: set[str] = set()
    normalized_facts: list[dict[str, object]] = []
    for index, item in enumerate(facts):
        fact = _require_keys(item, {
            "factId", "kind", "subjectId", "predicate", "statement", "evidenceBlockIds",
        }, f"facts[{index}]")
        fact_id = _require_identifier(fact["factId"], f"facts[{index}].factId")
        if fact_id in fact_ids:
            raise AssetV3ShadowError("facts.factId 不得重复")
        fact_ids.add(fact_id)
        if _clean(fact["kind"]) not in FACT_KINDS:
            raise AssetV3ShadowError(f"facts[{index}].kind 不受支持")
        subject_id = _clean(fact["subjectId"])
        if subject_id and not re.fullmatch(r"[A-Za-z][A-Za-z0-9_-]{0,119}", subject_id):
            raise AssetV3ShadowError(f"facts[{index}].subjectId 不合法")
        evidence = _unique_strings(fact["evidenceBlockIds"], f"facts[{index}].evidenceBlockIds")
        if not set(evidence).issubset(declared_blocks):
            raise AssetV3ShadowError(f"facts[{index}] 使用了不存在的原文 blockId")
        normalized_facts.append({
            "factId": fact_id, "kind": _clean(fact["kind"]), "subjectId": subject_id,
            "predicate": _require_nonempty(fact["predicate"], f"facts[{index}].predicate"),
            "statement": _require_nonempty(fact["statement"], f"facts[{index}].statement"),
            "evidenceBlockIds": evidence,
        })
    subjects = data["subjects"]
    if not isinstance(subjects, list):
        raise AssetV3ShadowError("subjects 必须是数组")
    subject_ids: set[str] = set()
    normalized_subjects: list[dict[str, object]] = []
    for index, item in enumerate(subjects):
        subject = _require_keys(item, {
            "subjectId", "category", "nameClaims", "identityFactIds", "evidenceBlockIds",
        }, f"subjects[{index}]")
        subject_id = _require_identifier(subject["subjectId"], f"subjects[{index}].subjectId")
        if subject_id in subject_ids:
            raise AssetV3ShadowError("subjects.subjectId 不得重复")
        subject_ids.add(subject_id)
        category = _clean(subject["category"])
        if category not in CATEGORIES:
            raise AssetV3ShadowError(f"subjects[{index}].category 必须是五类资产之一")
        evidence = _unique_strings(subject["evidenceBlockIds"], f"subjects[{index}].evidenceBlockIds")
        if not set(evidence).issubset(declared_blocks):
            raise AssetV3ShadowError(f"subjects[{index}] 使用了不存在的原文 blockId")
        normalized_subjects.append({
            "subjectId": subject_id, "category": category,
            "nameClaims": _name_claims(subject["nameClaims"], f"subjects[{index}].nameClaims", declared_blocks),
            "identityFactIds": _unique_strings(
                subject["identityFactIds"], f"subjects[{index}].identityFactIds", fact_ids,
                require_nonempty=False,
            ),
            "evidenceBlockIds": evidence,
        })
    for fact in normalized_facts:
        if fact["subjectId"] and fact["subjectId"] not in subject_ids:
            raise AssetV3ShadowError(f"事实 {fact['factId']} 指向不存在的 subjectId")
    appearances = data["appearances"]
    if not isinstance(appearances, list):
        raise AssetV3ShadowError("appearances 必须是数组")
    appearance_ids: set[str] = set()
    normalized_appearances: list[dict[str, object]] = []
    subject_appearance_count: dict[str, int] = defaultdict(int)
    for index, item in enumerate(appearances):
        appearance = _require_keys(item, {
            "appearanceId", "subjectId", "presentationOrder", "visualFactIds",
            "evidenceBlockIds", "continuity", "formHint",
        }, f"appearances[{index}]")
        appearance_id = _require_identifier(appearance["appearanceId"], f"appearances[{index}].appearanceId")
        if appearance_id in appearance_ids:
            raise AssetV3ShadowError("appearances.appearanceId 不得重复")
        appearance_ids.add(appearance_id)
        subject_id = _require_identifier(appearance["subjectId"], f"appearances[{index}].subjectId")
        if subject_id not in subject_ids:
            raise AssetV3ShadowError(f"appearances[{index}] 指向不存在的 subjectId")
        if type(appearance["presentationOrder"]) is not int or appearance["presentationOrder"] < 1:
            raise AssetV3ShadowError(f"appearances[{index}].presentationOrder 必须是正整数")
        visual_fact_ids = _unique_strings(
            appearance["visualFactIds"], f"appearances[{index}].visualFactIds", fact_ids,
            require_nonempty=False,
        )
        if any(next(f for f in normalized_facts if f["factId"] == item_id)["kind"] not in {"visual_state", "visual_transition"} for item_id in visual_fact_ids):
            raise AssetV3ShadowError(f"appearances[{index}].visualFactIds 只能引用视觉事实")
        evidence = _unique_strings(appearance["evidenceBlockIds"], f"appearances[{index}].evidenceBlockIds")
        if not set(evidence).issubset(declared_blocks):
            raise AssetV3ShadowError(f"appearances[{index}] 使用了不存在的原文 blockId")
        continuity = _clean(appearance["continuity"])
        if continuity not in {"continuous", "time_jump", "unknown"}:
            raise AssetV3ShadowError(f"appearances[{index}].continuity 无效")
        form_hint = _clean(appearance["formHint"])
        if form_hint not in {"same", "new", "ambiguous", "unspecified"}:
            raise AssetV3ShadowError(f"appearances[{index}].formHint 无效")
        normalized_appearances.append({
            "appearanceId": appearance_id, "subjectId": subject_id,
            "presentationOrder": appearance["presentationOrder"], "visualFactIds": visual_fact_ids,
            "evidenceBlockIds": evidence, "continuity": continuity, "formHint": form_hint,
        })
        subject_appearance_count[subject_id] += 1
    # Identity observations and visual asset observations are intentionally
    # separate. A subject may be mentioned or established by dialogue without
    # appearing on screen; only subjects with appearances become production
    # asset candidates downstream.
    coverage = _require_keys(data["coverage"], {"processedBlockIds", "unresolvedBlockIds"}, "coverage")
    processed = _unique_strings(coverage["processedBlockIds"], "coverage.processedBlockIds")
    unresolved = coverage["unresolvedBlockIds"]
    if not isinstance(unresolved, list) or any(not isinstance(item, str) for item in unresolved):
        raise AssetV3ShadowError("coverage.unresolvedBlockIds 必须是字符串数组")
    if not set(processed).issubset(declared_blocks) or not set(unresolved).issubset(declared_blocks):
        raise AssetV3ShadowError("coverage 只能引用本集原文 blockId")
    if set(processed).intersection(unresolved) or set(processed).union(unresolved) != declared_blocks:
        raise AssetV3ShadowError("coverage 必须恰好覆盖全部原文 blockId，且不重叠")
    if not isinstance(data["exclusions"], list):
        raise AssetV3ShadowError("exclusions 必须是数组")
    return {
        "schemaVersion": SCHEMA_VERSION, "episode": data["episode"], "sourceSha256": data["sourceSha256"],
        "facts": normalized_facts, "subjects": normalized_subjects,
        "appearances": normalized_appearances, "exclusions": data["exclusions"],
        "coverage": {"processedBlockIds": processed, "unresolvedBlockIds": list(unresolved)},
    }


@dataclass(frozen=True)
class ShadowPaths:
    root: Path
    episodes: Path
    index: Path
    sealed: Path
    recall_audit_inputs: Path
    recall_audit_receipts: Path
    identity_inputs: Path
    identity_receipts: Path
    entities: Path
    visual_inputs: Path
    visual_receipts: Path
    projection: Path
    checkpoints: Path
    checkpoint_index: Path
    rollback_backups: Path


class V3ShadowStore:
    """Filesystem store for one V3 validation run, outside formal Cache."""

    def __init__(self, project_root: Path, run_id: str):
        if not RUN_ID_RE.fullmatch(run_id):
            raise AssetV3ShadowError("runId 只能包含字母、数字、_ 和 -")
        root = project_root.resolve(strict=True)
        if not root.is_dir():
            raise AssetV3ShadowError("项目根不是目录")
        run_root = root / ".local" / "asset-v3-shadow" / run_id
        self.project_root = root
        self.run_id = run_id
        self.paths = ShadowPaths(
            root=run_root, episodes=run_root / "episodes", index=run_root / "index.json",
            sealed=run_root / "sealed.json", identity_inputs=run_root / "identity-inputs",
            recall_audit_inputs=run_root / "recall-audit-inputs",
            recall_audit_receipts=run_root / "recall-audit-receipts",
            identity_receipts=run_root / "identity-receipts", entities=run_root / "entities.json",
            visual_inputs=run_root / "visual-inputs", visual_receipts=run_root / "visual-receipts",
            projection=run_root / "projection.json",
            checkpoints=run_root / "checkpoints", checkpoint_index=run_root / "checkpoint-index.json",
            rollback_backups=run_root / "rollback-backups",
        )

    def _mutable_state_paths(self) -> dict[str, Path]:
        """The entire mutable shadow state, deliberately excluding snapshots.

        All entries are explicit children of this run directory.  This makes
        rollback bounded to one V3 run and prevents it from ever touching the
        formal cache, registry, workbook, or another run.
        """
        return {
            "run.json": self.paths.root / "run.json",
            "episodes": self.paths.episodes,
            "index.json": self.paths.index,
            "sealed.json": self.paths.sealed,
            "recall-audit-inputs": self.paths.recall_audit_inputs,
            "recall-audit-receipts": self.paths.recall_audit_receipts,
            "identity-inputs": self.paths.identity_inputs,
            "identity-receipts": self.paths.identity_receipts,
            "entities.json": self.paths.entities,
            "visual-inputs": self.paths.visual_inputs,
            "visual-receipts": self.paths.visual_receipts,
            "visual-plan.json": self.paths.root / "visual-plan.json",
            "projection.json": self.paths.projection,
        }

    def _assert_owned_path(self, path: Path) -> None:
        try:
            path.resolve(strict=False).relative_to(self.paths.root.resolve(strict=False))
        except ValueError as exc:
            raise AssetV3ShadowError("V3 shadow 回滚路径越出当前 run") from exc

    def _copy_state_path(self, source: Path, destination: Path) -> None:
        self._assert_owned_path(source)
        if source.is_symlink():
            raise AssetV3ShadowError("V3 shadow 状态中不允许符号链接")
        if source.is_dir():
            shutil.copytree(source, destination, symlinks=False)
        else:
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, destination)

    def _checkpoint(self, stage: str, *, detail: dict[str, object] | None = None) -> str:
        """Persist a full, immutable rollback point after a state transition."""
        slug = re.sub(r"[^A-Z0-9_-]+", "-", stage.upper()).strip("-")
        if not slug:
            raise AssetV3ShadowError("checkpoint stage 无效")
        self.paths.checkpoints.mkdir(parents=True, exist_ok=True)
        existing = sorted(path for path in self.paths.checkpoints.iterdir() if path.is_dir())
        checkpoint_id = f"CP-{len(existing) + 1:06d}-{slug}"
        checkpoint_root = self.paths.checkpoints / checkpoint_id
        snapshot = checkpoint_root / "snapshot"
        saved_paths: list[str] = []
        for relative, source in self._mutable_state_paths().items():
            if source.exists():
                self._copy_state_path(source, snapshot / relative)
                saved_paths.append(relative)
        manifest = {
            "checkpointId": checkpoint_id,
            "createdAt": datetime.now(timezone.utc).isoformat(),
            "stage": stage,
            "runId": self.run_id,
            "formalCacheWrites": False,
            "statePaths": saved_paths,
            "detail": detail or {},
        }
        _write(checkpoint_root / "manifest.json", manifest)
        index = _read(self.paths.checkpoint_index) if self.paths.checkpoint_index.exists() else {"checkpoints": []}
        if not isinstance(index, dict) or not isinstance(index.get("checkpoints"), list):
            raise AssetV3ShadowError("V3 shadow checkpoint 索引损坏")
        updated = {
            "checkpoints": [*index["checkpoints"], manifest],
            "activeCheckpointId": checkpoint_id,
        }
        _write(self.paths.checkpoint_index, updated)
        return checkpoint_id

    def list_checkpoints(self) -> dict[str, object]:
        self._run()
        index = _read(self.paths.checkpoint_index) if self.paths.checkpoint_index.exists() else {"checkpoints": []}
        if not isinstance(index, dict) or not isinstance(index.get("checkpoints"), list):
            raise AssetV3ShadowError("V3 shadow checkpoint 索引损坏")
        return {
            "ok": True,
            "shadow": True,
            "runId": self.run_id,
            "activeCheckpointId": index.get("activeCheckpointId"),
            "checkpoints": index["checkpoints"],
        }

    def rollback(self, checkpoint_id: str) -> dict[str, object]:
        """Restore an exact run-local snapshot and retain the replaced state."""
        checkpoint_id = _require_identifier(checkpoint_id, "checkpointId")
        checkpoint_root = self.paths.checkpoints / checkpoint_id
        manifest_path = checkpoint_root / "manifest.json"
        snapshot = checkpoint_root / "snapshot"
        manifest = _read(manifest_path)
        if not isinstance(manifest, dict) or manifest.get("checkpointId") != checkpoint_id:
            raise AssetV3ShadowError("找不到有效的 V3 shadow checkpoint")
        if not snapshot.is_dir() or not isinstance(manifest.get("statePaths"), list):
            raise AssetV3ShadowError("V3 shadow checkpoint 快照损坏")
        allowed = self._mutable_state_paths()
        state_paths = manifest["statePaths"]
        if any(not isinstance(item, str) or item not in allowed for item in state_paths):
            raise AssetV3ShadowError("V3 shadow checkpoint 包含未授权状态路径")

        backup_id = "RB-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
        backup_root = self.paths.rollback_backups / backup_id
        backup_snapshot = backup_root / "snapshot"
        for relative, target in allowed.items():
            if target.exists():
                self._copy_state_path(target, backup_snapshot / relative)
        _write(backup_root / "manifest.json", {
            "backupId": backup_id,
            "createdAt": datetime.now(timezone.utc).isoformat(),
            "replacedByRollbackTo": checkpoint_id,
            "formalCacheWrites": False,
        })

        # Targets are the fixed, run-local paths listed above.  The state just
        # replaced remains under rollback-backups, so an operator can recover
        # even from choosing the wrong checkpoint.
        for target in allowed.values():
            self._assert_owned_path(target)
            if target.is_symlink():
                raise AssetV3ShadowError("V3 shadow 状态中不允许符号链接")
            if target.is_dir():
                shutil.rmtree(target)
            elif target.exists():
                target.unlink()
        for relative in state_paths:
            source = snapshot / relative
            if not source.exists():
                raise AssetV3ShadowError("V3 shadow checkpoint 缺少状态文件")
            self._copy_state_path(source, allowed[relative])

        index = _read(self.paths.checkpoint_index) if self.paths.checkpoint_index.exists() else {"checkpoints": []}
        if not isinstance(index, dict) or not isinstance(index.get("checkpoints"), list):
            index = {"checkpoints": []}
        _write(self.paths.checkpoint_index, {
            "checkpoints": index["checkpoints"],
            "activeCheckpointId": checkpoint_id,
            "lastRollbackBackupId": backup_id,
        })
        return {
            "ok": True, "shadow": True, "runId": self.run_id,
            "rolledBackTo": checkpoint_id, "rollbackBackupId": backup_id,
            "formalCacheWritten": False,
        }

    def initialize(self, expected_episodes: list[int]) -> dict[str, object]:
        if not expected_episodes or any(type(item) is not int or item < 1 for item in expected_episodes):
            raise AssetV3ShadowError("expectedEpisodes 必须是非空正整数数组")
        if len(set(expected_episodes)) != len(expected_episodes):
            raise AssetV3ShadowError("expectedEpisodes 不得重复")
        if self.paths.root.exists():
            existing = _read(self.paths.root / "run.json")
            if isinstance(existing, dict) and existing.get("expectedEpisodes") == sorted(expected_episodes):
                return existing
            raise AssetV3ShadowError("该 V3 shadow run 已存在且输入清单不同；请使用新 runId")
        _write(self.paths.root / "run.json", {
            "schemaVersion": SCHEMA_VERSION, "runId": self.run_id,
            "expectedEpisodes": sorted(expected_episodes), "mode": "shadow",
            "formalCacheWrites": False,
        })
        self._checkpoint("initialized")
        return _read(self.paths.root / "run.json")  # type: ignore[return-value]

    def _run(self) -> dict[str, object]:
        value = _read(self.paths.root / "run.json")
        if not isinstance(value, dict) or value.get("schemaVersion") != SCHEMA_VERSION:
            raise AssetV3ShadowError("V3 shadow run 尚未初始化或已损坏")
        return value

    def ingest_episode(
        self,
        payload: object,
        source_block_ids: set[str],
        *,
        expected_source_sha256: str | None = None,
    ) -> dict[str, object]:
        run = self._run()
        episode = payload.get("episode") if isinstance(payload, dict) else None
        if episode not in run["expectedEpisodes"]:
            raise AssetV3ShadowError("该 episode 不在本次 shadow run 的冻结清单中")
        normalized = validate_episode(
            payload, source_block_ids=source_block_ids,
            expected_source_sha256=expected_source_sha256,
        )
        target = self.paths.episodes / f"EP{normalized['episode']:04d}.json"
        if target.exists() and _read(target) != normalized:
            raise AssetV3ShadowError("同一集的 V3 回执已存在且内容不同；请创建新的 shadow run")
        _write(target, normalized)
        self._rebuild_index()
        checkpoint_id = self._checkpoint(
            f"ingest-ep{normalized['episode']:04d}", detail={"episode": normalized["episode"]},
        )
        return {
            "ok": True, "runId": self.run_id, "episode": normalized["episode"], "shadow": True,
            "checkpointId": checkpoint_id,
        }

    def _episodes(self) -> list[dict[str, object]]:
        run = self._run()
        episodes = []
        for number in run["expectedEpisodes"]:
            path = self.paths.episodes / f"EP{number:04d}.json"
            if path.exists():
                value = _read(path)
                if not isinstance(value, dict):
                    raise AssetV3ShadowError(f"第 {number} 集 V3 回执损坏")
                episodes.append(value)
        return episodes

    def _rebuild_index(self) -> None:
        subjects: list[dict[str, object]] = []
        anchor_index: dict[str, list[str]] = defaultdict(list)
        for episode in self._episodes():
            number = episode["episode"]
            appearances_by_subject: dict[str, list[dict[str, object]]] = defaultdict(list)
            facts_by_subject: dict[str, list[dict[str, object]]] = defaultdict(list)
            for appearance in episode["appearances"]:
                appearances_by_subject[appearance["subjectId"]].append(appearance)
            for fact in episode["facts"]:
                if fact["subjectId"]:
                    facts_by_subject[fact["subjectId"]].append(fact)
            for subject in episode["subjects"]:
                global_id = f"EP{number:04d}:{subject['subjectId']}"
                anchors = []
                for claim in subject["nameClaims"]:
                    key = _normal(claim["name"])
                    if key and len(key) >= 2 and not GENERIC_NAME_RE.fullmatch(key):
                        anchors.append(key)
                        anchor_index[key].append(global_id)
                subjects.append({
                    "globalSubjectId": global_id, "episode": number,
                    "localSubjectId": subject["subjectId"], "category": subject["category"],
                    "nameClaims": subject["nameClaims"], "identityFactIds": subject["identityFactIds"],
                    # Identity packages must carry the original atomic facts,
                    # not only opaque fact IDs.  This is essential for an alias
                    # such as 老周 → 周炎 → 铁血侠 that has no shared spelling.
                    "identityFacts": [
                        fact for fact in facts_by_subject[subject["subjectId"]]
                        if fact["kind"] in {
                            "identity", "affiliation", "role_status", "relationship",
                            "function_capability", "negative_constraint",
                        }
                    ],
                    "anchors": sorted(set(anchors)), "appearanceCount": len(appearances_by_subject[subject["subjectId"]]),
                })
        _write(self.paths.index, {
            "schemaVersion": SCHEMA_VERSION, "indexedEpisodeCount": len(self._episodes()),
            "subjects": subjects, "anchors": dict(sorted(anchor_index.items())),
        })

    def seal(self) -> dict[str, object]:
        run = self._run()
        expected = set(run["expectedEpisodes"])
        completed = {item["episode"] for item in self._episodes()}
        missing = sorted(expected - completed)
        if missing:
            raise AssetV3ShadowError(f"不能封账：尚未写入第 {','.join(map(str, missing))} 集")
        index = _read(self.paths.index)
        if not isinstance(index, dict):
            raise AssetV3ShadowError("增量索引不存在")
        subjects = index.get("subjects")
        anchors = index.get("anchors")
        if not isinstance(subjects, list) or not isinstance(anchors, dict):
            raise AssetV3ShadowError("增量索引损坏")
        # Deterministic candidate recall: exact, non-generic claim anchors only.
        # It only creates candidate families; it never declares same-entity.
        parent = {item["globalSubjectId"]: item["globalSubjectId"] for item in subjects}
        category = {item["globalSubjectId"]: item["category"] for item in subjects}
        def find(item: str) -> str:
            while parent[item] != item:
                parent[item] = parent[parent[item]]
                item = parent[item]
            return item
        def union(left: str, right: str) -> None:
            left_root, right_root = find(left), find(right)
            if left_root != right_root:
                parent[right_root] = left_root
        for values in anchors.values():
            values = [item for item in values if isinstance(item, str)]
            for left_index, left in enumerate(values):
                for right in values[left_index + 1:]:
                    if category[left] == category[right]:
                        union(left, right)
        groups: dict[str, list[str]] = defaultdict(list)
        for item in sorted(parent):
            groups[find(item)].append(item)
        ordered_groups = sorted(groups.values(), key=lambda values: (min(int(value[2:6]) for value in values), values))
        families = []
        for serial, members in enumerate(ordered_groups, start=1):
            family_id = f"FAMILY-{serial:06d}"
            families.append({"familyId": family_id, "memberSubjectIds": sorted(members)})
        weak = [
            item["globalSubjectId"] for item in subjects
            if len(item.get("anchors", [])) == 0
        ]
        sealed = {
            "schemaVersion": SCHEMA_VERSION, "runId": self.run_id,
            "episodeCount": len(completed), "indexSha256": _sha(index), "families": families,
            # This is deliberate: weak/unanchored subjects are not silently
            # discarded. The next Agent step receives them in audit shards.
            "recallAuditSubjectIds": sorted(weak),
            "recallAuditApplied": False,
        }
        _write(self.paths.sealed, sealed)
        checkpoint_id = self._checkpoint("sealed", detail={"episodeCount": len(completed)})
        return {
            "ok": True, "shadow": True, "episodeCount": len(completed),
            "familyCount": len(families), "recallAuditCount": len(weak),
            "checkpointId": checkpoint_id,
        }

    def prepare_recall_audit(self, *, max_members: int = 60) -> dict[str, object]:
        """Build exhaustive *routing* packs for disconnected singleton families.

        Every pair of chunks is emitted once.  That is intentionally more
        expensive than top-K semantic recall, but it cannot silently omit the
        老周/周炎 type of alias bridge before final identity adjudication.
        """
        if type(max_members) is not int or not 2 <= max_members <= 200:
            raise AssetV3ShadowError("maxMembers 必须在 2 到 200 之间")
        sealed = _read(self.paths.sealed)
        index = _read(self.paths.index)
        if not isinstance(sealed, dict) or not isinstance(index, dict):
            raise AssetV3ShadowError("必须先封账")
        if sealed.get("recallAuditApplied") is True:
            return {"ok": True, "shadow": True, "auditIds": []}
        by_id = {item["globalSubjectId"]: item for item in index["subjects"]}
        by_category: dict[str, list[dict[str, object]]] = defaultdict(list)
        for family in sealed["families"]:
            members = family["memberSubjectIds"]
            if len(members) == 1:
                subject = by_id[members[0]]
                by_category[subject["category"]].append({
                    "familyId": family["familyId"], "memberSubjectIds": members,
                    "subject": subject,
                })
        audit_ids: list[str] = []
        for category, families in sorted(by_category.items()):
            chunks = [families[index:index + max_members] for index in range(0, len(families), max_members)]
            for left_index, left in enumerate(chunks):
                for right_index in range(left_index, len(chunks)):
                    candidates = left if left_index == right_index else left + chunks[right_index]
                    audit_id = f"RECALL-{category}-{left_index + 1:03d}-{right_index + 1:03d}"
                    package = {
                        "schemaVersion": SCHEMA_VERSION, "auditId": audit_id, "category": category,
                        "familyIds": [item["familyId"] for item in candidates], "families": candidates,
                        "decisionContract": "candidate_routing_only",
                    }
                    package["inputSha256"] = _sha(package)
                    _write(self.paths.recall_audit_inputs / f"{audit_id}.json", package)
                    audit_ids.append(audit_id)
        checkpoint_id = self._checkpoint("recall-inputs", detail={"auditCount": len(audit_ids)})
        return {"ok": True, "shadow": True, "auditIds": audit_ids, "checkpointId": checkpoint_id}

    def write_recall_audit_decision(self, audit_id: str, receipt: object) -> dict[str, object]:
        package = _read(self.paths.recall_audit_inputs / f"{audit_id}.json")
        if not isinstance(package, dict):
            raise AssetV3ShadowError("召回审计输入包损坏")
        data = _require_keys(receipt, {"auditId", "inputSha256", "candidateFamilyGroups"}, "召回审计回执")
        if data["auditId"] != audit_id or data["inputSha256"] != package["inputSha256"]:
            raise AssetV3ShadowError("召回审计回执不属于当前封账输入")
        allowed = set(package["familyIds"])
        if not isinstance(data["candidateFamilyGroups"], list):
            raise AssetV3ShadowError("candidateFamilyGroups 必须是数组")
        groups = []
        for index, item in enumerate(data["candidateFamilyGroups"]):
            group = _require_keys(item, {"familyIds", "reason"}, f"candidateFamilyGroups[{index}]")
            family_ids = _unique_strings(group["familyIds"], f"candidateFamilyGroups[{index}].familyIds", allowed)
            if len(family_ids) < 2:
                raise AssetV3ShadowError("召回审计分组至少需要两个不同 family")
            groups.append({"familyIds": family_ids, "reason": _require_nonempty(group["reason"], f"candidateFamilyGroups[{index}].reason")})
        _write(self.paths.recall_audit_receipts / f"{audit_id}.json", {"auditId": audit_id, "inputSha256": package["inputSha256"], "candidateFamilyGroups": groups})
        checkpoint_id = self._checkpoint("recall-receipt", detail={"auditId": audit_id})
        return {"ok": True, "shadow": True, "auditId": audit_id, "checkpointId": checkpoint_id}

    def apply_recall_audit(self) -> dict[str, object]:
        sealed = _read(self.paths.sealed)
        if not isinstance(sealed, dict):
            raise AssetV3ShadowError("必须先封账")
        if sealed.get("recallAuditApplied") is True:
            return {"ok": True, "shadow": True, "familyCount": len(sealed["families"]), "mergedFamilyCount": 0}
        packages = sorted(self.paths.recall_audit_inputs.glob("RECALL-*.json"))
        for path in packages:
            if not (self.paths.recall_audit_receipts / path.name).exists():
                raise AssetV3ShadowError(f"召回审计 {path.stem} 尚未提交回执")
        parent = {item["familyId"]: item["familyId"] for item in sealed["families"]}
        members_by_family = {item["familyId"]: item["memberSubjectIds"] for item in sealed["families"]}
        def find(item: str) -> str:
            while parent[item] != item:
                parent[item] = parent[parent[item]]
                item = parent[item]
            return item
        def union(left: str, right: str) -> None:
            left_root, right_root = find(left), find(right)
            if left_root != right_root:
                parent[right_root] = left_root
        for path in packages:
            decision = _read(self.paths.recall_audit_receipts / path.name)
            for group in decision["candidateFamilyGroups"]:
                for family_id in group["familyIds"][1:]:
                    union(group["familyIds"][0], family_id)
        merged: dict[str, list[str]] = defaultdict(list)
        for family_id, members in members_by_family.items():
            merged[find(family_id)].extend(members)
        families = [
            {"familyId": f"FAMILY-{index:06d}", "memberSubjectIds": sorted(members)}
            for index, members in enumerate(sorted(merged.values(), key=lambda values: values), start=1)
        ]
        updated = {**sealed, "families": families, "recallAuditApplied": True}
        _write(self.paths.sealed, updated)
        checkpoint_id = self._checkpoint("recall-applied", detail={"familyCount": len(families)})
        return {"ok": True, "shadow": True, "familyCount": len(families), "mergedFamilyCount": len(members_by_family) - len(families), "checkpointId": checkpoint_id}

    def prepare_identity_inputs(self, *, max_members: int = 80) -> dict[str, object]:
        if type(max_members) is not int or not 2 <= max_members <= 300:
            raise AssetV3ShadowError("maxMembers 必须在 2 到 300 之间")
        sealed = _read(self.paths.sealed)
        index = _read(self.paths.index)
        if not isinstance(sealed, dict) or not isinstance(index, dict):
            raise AssetV3ShadowError("必须先封账")
        if sealed.get("recallAuditApplied") is not True:
            raise AssetV3ShadowError("必须先完成无共同锚点主体的召回审计")
        by_id = {item["globalSubjectId"]: item for item in index["subjects"]}
        created = []
        for family in sealed["families"]:
            members = family["memberSubjectIds"]
            # Singleton has no identity ambiguity; it is materialized locally.
            if len(members) < 2:
                continue
            # A family is never truncated. Large families are represented by
            # overlapping token-budget shards and a final full membership manifest.
            shards = [members[index:index + max_members] for index in range(0, len(members), max_members)]
            if len(shards) > 1:
                for index in range(1, len(shards)):
                    shards[index] = sorted(set(shards[index - 1][-2:] + shards[index]))
            package = {
                "schemaVersion": SCHEMA_VERSION, "familyId": family["familyId"],
                "allMemberSubjectIds": members, "shards": [
                    {"shardId": f"{family['familyId']}-S{number:03d}", "memberSubjectIds": shard,
                     "subjects": [by_id[item] for item in shard]}
                    for number, shard in enumerate(shards, start=1)
                ],
                "decisionContract": "complete_partition",
            }
            package["inputSha256"] = _sha(package)
            _write(self.paths.identity_inputs / f"{family['familyId']}.json", package)
            created.append(family["familyId"])
        checkpoint_id = self._checkpoint("identity-inputs", detail={"familyCount": len(created)})
        return {"ok": True, "shadow": True, "familyIds": created, "checkpointId": checkpoint_id}

    def write_identity_decision(self, family_id: str, receipt: object) -> dict[str, object]:
        package_path = self.paths.identity_inputs / f"{family_id}.json"
        package = _read(package_path)
        if not isinstance(package, dict):
            raise AssetV3ShadowError("身份输入包损坏")
        data = _require_keys(receipt, {
            "familyId", "inputSha256", "partitions", "cannotLinks", "relatedLinks", "unresolvedSubjectIds",
        }, "身份完整分区回执")
        if data["familyId"] != family_id or data["inputSha256"] != package["inputSha256"]:
            raise AssetV3ShadowError("身份回执不属于当前封账输入")
        members = set(package["allMemberSubjectIds"])
        partitions = data["partitions"]
        if not isinstance(partitions, list) or not partitions:
            raise AssetV3ShadowError("partitions 必须是非空数组")
        covered: list[str] = []
        normalized = []
        for index, item in enumerate(partitions):
            partition = _require_keys(item, {"partitionId", "memberSubjectIds", "canonicalSubjectId", "evidenceSubjectIds"}, f"partitions[{index}]")
            ids = _unique_strings(partition["memberSubjectIds"], f"partitions[{index}].memberSubjectIds", members)
            canonical = _require_identifier(partition["canonicalSubjectId"], f"partitions[{index}].canonicalSubjectId")
            if canonical not in ids:
                raise AssetV3ShadowError(f"partitions[{index}].canonicalSubjectId 必须属于本分区")
            evidence = _unique_strings(partition["evidenceSubjectIds"], f"partitions[{index}].evidenceSubjectIds", members)
            normalized.append({"partitionId": _require_identifier(partition["partitionId"], f"partitions[{index}].partitionId"), "memberSubjectIds": ids, "canonicalSubjectId": canonical, "evidenceSubjectIds": evidence})
            covered.extend(ids)
        if set(covered) != members or len(set(covered)) != len(covered):
            raise AssetV3ShadowError("身份 partitions 必须恰好覆盖该 family 的每个 subject 一次")
        def links(value: object, label: str) -> list[dict[str, str]]:
            if not isinstance(value, list):
                raise AssetV3ShadowError(f"{label} 必须是数组")
            output = []
            for index, item in enumerate(value):
                link = _require_keys(item, {"leftSubjectId", "rightSubjectId", "reason"}, f"{label}[{index}]")
                left = _require_identifier(link["leftSubjectId"], f"{label}[{index}].leftSubjectId")
                right = _require_identifier(link["rightSubjectId"], f"{label}[{index}].rightSubjectId")
                if left not in members or right not in members or left == right:
                    raise AssetV3ShadowError(f"{label}[{index}] 必须连接同一 family 内两个不同 subject")
                output.append({"leftSubjectId": left, "rightSubjectId": right, "reason": _require_nonempty(link["reason"], f"{label}[{index}].reason")})
            return output
        unresolved = _unique_strings(data["unresolvedSubjectIds"], "unresolvedSubjectIds", members) if data["unresolvedSubjectIds"] else []
        normalized_receipt = {
            "familyId": family_id, "inputSha256": package["inputSha256"], "partitions": normalized,
            "cannotLinks": links(data["cannotLinks"], "cannotLinks"), "relatedLinks": links(data["relatedLinks"], "relatedLinks"),
            "unresolvedSubjectIds": unresolved,
        }
        _write(self.paths.identity_receipts / f"{family_id}.json", normalized_receipt)
        checkpoint_id = self._checkpoint("identity-receipt", detail={"familyId": family_id})
        return {"ok": True, "shadow": True, "familyId": family_id, "checkpointId": checkpoint_id}

    def materialize_entities(self) -> dict[str, object]:
        sealed = _read(self.paths.sealed)
        index = _read(self.paths.index)
        if not isinstance(sealed, dict) or not isinstance(index, dict):
            raise AssetV3ShadowError("必须先封账")
        subject_meta = {item["globalSubjectId"]: item for item in index["subjects"]}
        entities: list[dict[str, object]] = []
        for family in sealed["families"]:
            family_id, members = family["familyId"], family["memberSubjectIds"]
            receipt_path = self.paths.identity_receipts / f"{family_id}.json"
            if len(members) == 1:
                partitions = [{"partitionId": f"{family_id}-LOCAL", "memberSubjectIds": members, "canonicalSubjectId": members[0], "evidenceSubjectIds": []}]
                unresolved = []
            elif not receipt_path.exists():
                raise AssetV3ShadowError(f"身份 family {family_id} 尚未提交完整分区")
            else:
                receipt = _read(receipt_path)
                partitions, unresolved = receipt["partitions"], receipt["unresolvedSubjectIds"]
            for partition in partitions:
                categories = {subject_meta[item]["category"] for item in partition["memberSubjectIds"]}
                if len(categories) != 1:
                    raise AssetV3ShadowError("同一实体分区不得跨生产类别；请作为 relatedLink 处理")
                entities.append({
                    "familyId": family_id, "partitionId": partition["partitionId"],
                    "memberSubjectIds": partition["memberSubjectIds"], "canonicalSubjectId": partition["canonicalSubjectId"],
                    "category": next(iter(categories)), "unresolved": bool(set(partition["memberSubjectIds"]) & set(unresolved)),
                    "visuallyPresent": any(subject_meta[item]["appearanceCount"] > 0 for item in partition["memberSubjectIds"]),
                })
        entities.sort(key=lambda item: min((subject_meta[member]["episode"], member) for member in item["memberSubjectIds"]))
        for index, entity in enumerate(entities, start=1):
            entity["entityId"] = f"ENTITY-{index:06d}"
        _write(self.paths.entities, {"schemaVersion": SCHEMA_VERSION, "entities": entities})
        checkpoint_id = self._checkpoint("entities", detail={"entityCount": len(entities)})
        return {"ok": True, "shadow": True, "entityCount": len(entities), "checkpointId": checkpoint_id}

    def prepare_visual_inputs(self) -> dict[str, object]:
        entities_doc = _read(self.paths.entities)
        if not isinstance(entities_doc, dict):
            raise AssetV3ShadowError("必须先完成身份实体化")
        episodes = self._episodes()
        by_subject: dict[str, list[dict[str, object]]] = defaultdict(list)
        facts_by_subject: dict[str, list[dict[str, object]]] = defaultdict(list)
        for episode in episodes:
            prefix = f"EP{episode['episode']:04d}:"
            for appearance in episode["appearances"]:
                by_subject[prefix + appearance["subjectId"]].append({**appearance, "episode": episode["episode"], "globalAppearanceId": prefix + appearance["appearanceId"]})
            for fact in episode["facts"]:
                if fact["subjectId"]:
                    facts_by_subject[prefix + fact["subjectId"]].append({**fact, "episode": episode["episode"]})
        pending = []
        for entity in entities_doc["entities"]:
            if entity.get("visuallyPresent") is not True:
                continue
            timeline = sorted(
                [appearance for subject in entity["memberSubjectIds"] for appearance in by_subject[subject]],
                key=lambda item: (item["episode"], item["presentationOrder"], item["globalAppearanceId"]),
            )
            # Fully explicit one-shot entities can be resolved locally. All
            # ambiguous or multi-state timelines are sent as one entity package,
            # never inflated into a pairwise visual-case fan-out.
            needs_agent = len(timeline) > 1 and any(item["formHint"] in {"new", "ambiguous"} for item in timeline)
            if not needs_agent:
                pending.append({"entityId": entity["entityId"], "auto": True, "timeline": timeline})
                continue
            package = {
                "schemaVersion": SCHEMA_VERSION, "entityId": entity["entityId"], "category": entity["category"],
                "appearanceIds": [item["globalAppearanceId"] for item in timeline], "timeline": timeline,
                "visualFacts": [fact for subject in entity["memberSubjectIds"] for fact in facts_by_subject[subject] if fact["kind"] in {"visual_state", "visual_transition"}],
                "decisionContract": "complete_partition",
            }
            package["inputSha256"] = _sha(package)
            _write(self.paths.visual_inputs / f"{entity['entityId']}.json", package)
            pending.append({"entityId": entity["entityId"], "auto": False, "timeline": timeline})
        _write(self.paths.root / "visual-plan.json", {"entities": pending})
        agent_entity_ids = [item["entityId"] for item in pending if not item["auto"]]
        checkpoint_id = self._checkpoint("visual-inputs", detail={"agentEntityCount": len(agent_entity_ids)})
        return {
            "ok": True, "shadow": True, "agentEntityCount": len(agent_entity_ids),
            "agentEntityIds": agent_entity_ids,
            "autoEntityCount": sum(item["auto"] for item in pending),
            "checkpointId": checkpoint_id,
        }

    def write_visual_decision(self, entity_id: str, receipt: object) -> dict[str, object]:
        package = _read(self.paths.visual_inputs / f"{entity_id}.json")
        if not isinstance(package, dict):
            raise AssetV3ShadowError("视觉输入包损坏")
        data = _require_keys(receipt, {"entityId", "inputSha256", "forms", "unresolvedAppearanceIds"}, "视觉形态完整分区回执")
        if data["entityId"] != entity_id or data["inputSha256"] != package["inputSha256"]:
            raise AssetV3ShadowError("视觉回执不属于当前实体时间线")
        allowed = set(package["appearanceIds"])
        if not isinstance(data["forms"], list) or not data["forms"]:
            raise AssetV3ShadowError("forms 必须是非空数组")
        covered: list[str] = []
        forms = []
        for index, item in enumerate(data["forms"]):
            form = _require_keys(item, {"formId", "appearanceIds", "canonicalAppearanceId", "productionRoute", "evidenceAppearanceIds"}, f"forms[{index}]")
            ids = _unique_strings(form["appearanceIds"], f"forms[{index}].appearanceIds", allowed)
            canonical = _require_identifier(form["canonicalAppearanceId"], f"forms[{index}].canonicalAppearanceId")
            if canonical not in ids:
                raise AssetV3ShadowError(f"forms[{index}].canonicalAppearanceId 必须属于本形态")
            route = _clean(form["productionRoute"])
            if route not in CATEGORIES:
                raise AssetV3ShadowError(f"forms[{index}].productionRoute 必须是五类资产之一")
            forms.append({"formId": _require_identifier(form["formId"], f"forms[{index}].formId"), "appearanceIds": ids, "canonicalAppearanceId": canonical, "productionRoute": route, "evidenceAppearanceIds": _unique_strings(form["evidenceAppearanceIds"], f"forms[{index}].evidenceAppearanceIds", allowed)})
            covered.extend(ids)
        if set(covered) != allowed or len(set(covered)) != len(covered):
            raise AssetV3ShadowError("视觉 forms 必须恰好覆盖实体全部 appearances 一次")
        unresolved = _unique_strings(data["unresolvedAppearanceIds"], "unresolvedAppearanceIds", allowed) if data["unresolvedAppearanceIds"] else []
        _write(self.paths.visual_receipts / f"{entity_id}.json", {"entityId": entity_id, "inputSha256": package["inputSha256"], "forms": forms, "unresolvedAppearanceIds": unresolved})
        checkpoint_id = self._checkpoint("visual-receipt", detail={"entityId": entity_id})
        return {"ok": True, "shadow": True, "entityId": entity_id, "checkpointId": checkpoint_id}

    def project(self) -> dict[str, object]:
        """Project V3 results into the existing formal record shape, shadow only."""
        entities_doc = _read(self.paths.entities)
        visual_plan = _read(self.paths.root / "visual-plan.json")
        if not isinstance(entities_doc, dict) or not isinstance(visual_plan, dict):
            raise AssetV3ShadowError("必须先准备视觉形态")
        plan = {item["entityId"]: item for item in visual_plan["entities"]}
        subject_claims: dict[str, list[dict[str, object]]] = {}
        facts: dict[str, dict[str, object]] = {}
        all_world_facts: list[dict[str, object]] = []
        for episode in self._episodes():
            prefix = f"EP{episode['episode']:04d}:"
            for subject in episode["subjects"]:
                subject_claims[prefix + subject["subjectId"]] = subject["nameClaims"]
            for fact in episode["facts"]:
                global_fact_id = prefix + fact["factId"]
                facts[global_fact_id] = {**fact, "globalFactId": global_fact_id, "episode": episode["episode"]}
                if fact["kind"] == "world_rule":
                    all_world_facts.append(facts[global_fact_id])
        assets: dict[str, list[dict[str, object]]] = {category: [] for category in CATEGORIES}
        design_inputs = []
        serial = 0
        for entity in entities_doc["entities"]:
            if entity.get("visuallyPresent") is not True:
                continue
            entity_id = entity["entityId"]
            current = plan[entity_id]
            if current["auto"]:
                forms = [{"formId": "AUTO-001", "appearanceIds": [item["globalAppearanceId"] for item in current["timeline"]], "canonicalAppearanceId": current["timeline"][0]["globalAppearanceId"], "productionRoute": entity["category"], "evidenceAppearanceIds": []}]
            else:
                receipt_path = self.paths.visual_receipts / f"{entity_id}.json"
                if not receipt_path.exists():
                    raise AssetV3ShadowError(f"实体 {entity_id} 尚未提交视觉完整分区")
                receipt = _read(receipt_path)
                forms = receipt["forms"]
            for form in forms:
                serial += 1
                relevant = [item for item in current["timeline"] if item["globalAppearanceId"] in set(form["appearanceIds"])]
                first = min(relevant, key=lambda item: (item["episode"], item["presentationOrder"]))
                category = form["productionRoute"]
                canonical_subject_id = first["globalAppearanceId"].split(":", 1)[0] + ":" + first["subjectId"]
                claims = subject_claims.get(canonical_subject_id, [])
                primary_name = claims[0]["name"] if claims else entity_id
                name = primary_name if len(forms) == 1 else f"{primary_name}（{form['formId']}）"
                aliases: list[str] = []
                seen_aliases = {_normal(name)}
                for subject_id in entity["memberSubjectIds"]:
                    for claim in subject_claims.get(subject_id, []):
                        candidate = _clean(claim["name"])
                        if candidate and _normal(candidate) not in seen_aliases:
                            aliases.append(candidate)
                            seen_aliases.add(_normal(candidate))
                visual_facts = []
                for appearance in relevant:
                    prefix = f"EP{appearance['episode']:04d}:"
                    for fact_id in appearance["visualFactIds"]:
                        fact = facts.get(prefix + fact_id)
                        if fact and fact["statement"] not in visual_facts:
                            visual_facts.append(fact["statement"])
                setting = "；".join(visual_facts) if visual_facts else UNSPECIFIED_SETTING
                member_facts = [
                    fact for fact in facts.values()
                    if fact["subjectId"] and f"EP{fact['episode']:04d}:{fact['subjectId']}" in entity["memberSubjectIds"]
                ]
                record: dict[str, object] = {
                    "entityId": entity_id, "assetId": f"{ASSET_PREFIX[category]}-{serial:03d}-EP{first['episode']}",
                    "assetName": name, "productionNotes": None, "scriptSetting": setting,
                    "inferenceBasis": None, "aliases": aliases, "firstRequiredEpisode": first["episode"],
                    "firstRequiredOrder": first["presentationOrder"],
                }
                if category in FACTION_CATEGORIES:
                    record["faction"] = "未明确｜未明确"
                assets[category].append(record)
                design_inputs.append({
                    "entityId": entity_id, "formId": form["formId"],
                    "baseDesignInput": {
                        "entityId": entity_id, "memberSubjectIds": entity["memberSubjectIds"],
                        "scriptFactRefs": [fact["globalFactId"] for fact in member_facts if fact["kind"] not in {"visual_state", "visual_transition"}],
                        "worldFactRefs": [fact["globalFactId"] for fact in all_world_facts],
                    },
                    "formDesignInput": {
                        "appearanceIds": form["appearanceIds"], "productionRoute": category,
                        "visualFactRefs": [fact["globalFactId"] for appearance in relevant for local_id in appearance["visualFactIds"] if (fact := facts.get(f"EP{appearance['episode']:04d}:{local_id}"))],
                    },
                })
        output = {"schemaVersion": SCHEMA_VERSION, "shadow": True, "formalCacheWritten": False, "assets": assets, "designInputs": design_inputs}
        _write(self.paths.projection, output)
        checkpoint_id = self._checkpoint("projected", detail={"assetCount": serial})
        return {"ok": True, "shadow": True, "formalCacheWritten": False, "assetCount": serial, "checkpointId": checkpoint_id}

    def status(self) -> dict[str, object]:
        run = self._run()
        completed = [item["episode"] for item in self._episodes()]
        index = _read(self.paths.checkpoint_index) if self.paths.checkpoint_index.exists() else {"checkpoints": []}
        if not isinstance(index, dict) or not isinstance(index.get("checkpoints"), list):
            raise AssetV3ShadowError("V3 shadow checkpoint 索引损坏")
        return {
            "ok": True, "shadow": True, "runId": self.run_id,
            "expectedEpisodes": run["expectedEpisodes"], "completedEpisodes": completed,
            "sealed": self.paths.sealed.exists(), "projected": self.paths.projection.exists(),
            "checkpointCount": len(index["checkpoints"]),
            "activeCheckpointId": index.get("activeCheckpointId"),
        }
