from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import engine.asset_evidence_compiler.project_pipeline as pipeline_module
from engine.asset_evidence_compiler.agent_receipt_errors import InvalidAgentReceiptError
from engine.asset_evidence_compiler.cache_layout import asset_engine_paths
from engine.asset_evidence_compiler.project_pipeline import (
    advance_stage,
    commit_stage_item,
    engine_status,
    list_stage_items,
    materialize_stage,
    prepare_project,
    publish_project,
    read_stage_inputs,
)
from engine.asset_evidence_compiler.observation_input import build_deterministic_seeds
from engine.asset_evidence_compiler.stage_repository import canonical_json, value_sha256
from engine.asset_evidence_compiler.store import EvidenceStore

LIB_DIRECTORY = Path(__file__).resolve().parents[2] / "scripts" / "lib"
if str(LIB_DIRECTORY) not in sys.path:
    sys.path.insert(0, str(LIB_DIRECTORY))
from asset_delivery_analysis import validate_analysis_delivery  # noqa: E402


class ProjectPipelineTest(unittest.TestCase):
    def _project(self, root: Path) -> Path:
        project = root / "project"
        screenplay = project / "剧本"
        screenplay.mkdir(parents=True)
        (screenplay / "demo.md").write_text(
            "# 雾港\n第1集\n1-1 夜/外 旧码头\n△沈砚站在门口。\n",
            encoding="utf-8",
        )
        return project

    def _stage_business_payload(self, project: Path, stage: str, item_id: str) -> dict:
        paths = asset_engine_paths(project)
        store = EvidenceStore(paths.run.parent)
        try:
            row = store.connection.execute(
                "SELECT payload FROM stage_items WHERE stage = ? AND item_id = ?",
                [stage, item_id],
            ).fetchone()
            payload = json.loads(row[0]) if isinstance(row[0], str) else row[0]
            return payload["businessPayload"]
        finally:
            store.close()

    def test_prepare_writes_only_engine_state_and_public_progress_metadata(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            project = self._project(Path(temporary))
            result = prepare_project(project)
            self.assertEqual(result["packets"], 1)
            paths = asset_engine_paths(project)
            self.assertTrue(paths.run.is_file())
            self.assertTrue(paths.database.is_file())
            self.assertFalse((paths.root / "published").exists())
            screenplay = project / "cache" / "screenplay"
            self.assertTrue((screenplay / "元数据" / "阅读进度.json").is_file())
            projection = json.loads(
                (screenplay / "统计" / "资产拆分概览.json").read_text(encoding="utf-8")
            )
            self.assertEqual(projection["runId"], result["runId"])
            self.assertEqual(projection["mode"], "candidate")
            self.assertEqual(projection["phase"], "observation")
            self.assertEqual(projection["total"], 0)
            self.assertFalse((screenplay / "单集原文").exists())
            self.assertFalse((screenplay / "身份消解" / "候选").exists())
            inputs = read_stage_inputs(project, "observation")
            self.assertEqual(len(inputs["items"]), 1)
            self.assertTrue(inputs["items"][0]["prompt"])
            item = inputs["items"][0]
            self.assertEqual(item["outputSchema"]["type"], "object")
            local_assertions = item["outputSchema"]["properties"]["s"]["items"]
            sdk_assertions = item["sdkOutputSchema"]["properties"]["s"]["items"]
            self.assertIn("oneOf", local_assertions)
            self.assertNotIn("anyOf", local_assertions)
            self.assertNotIn("oneOf", sdk_assertions)
            self.assertEqual(sdk_assertions["anyOf"], local_assertions["oneOf"])

    def test_pending_input_refreshes_a_stale_sdk_schema_without_reprepare(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            project = self._project(Path(temporary))
            prepared = prepare_project(project)
            paths = asset_engine_paths(project)
            store = EvidenceStore(paths.run.parent)
            try:
                item_id, raw_payload = store.connection.execute(
                    "SELECT item_id, payload FROM stage_items "
                    "WHERE run_id = ? AND stage = 'observation' AND status = 'PENDING'",
                    [prepared["runId"]],
                ).fetchone()
                payload = json.loads(raw_payload) if isinstance(raw_payload, str) else raw_payload
                assertions = payload["sdkOutputSchema"]["properties"]["s"]["items"]
                assertions["oneOf"] = assertions.pop("anyOf")
                stale_sha = value_sha256(payload)
                store.connection.execute(
                    "UPDATE stage_items SET input_sha256 = ?, payload = ? "
                    "WHERE run_id = ? AND stage = 'observation' AND item_id = ?",
                    [stale_sha, canonical_json(payload), prepared["runId"], item_id],
                )
            finally:
                store.close()

            item = read_stage_inputs(project, "observation")["items"][0]
            assertions = item["sdkOutputSchema"]["properties"]["s"]["items"]
            self.assertNotEqual(item["inputSha256"], stale_sha)
            self.assertNotIn("oneOf", assertions)
            self.assertIn("anyOf", assertions)

    def test_wire_v3_commit_is_atomic_idempotent_and_barrier_complete(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            project = self._project(Path(temporary))
            prepared = prepare_project(project)
            self.assertEqual(prepared["observationInputViewVersion"], 6)
            self.assertEqual(prepared["observationWireVersion"], 3)
            self.assertEqual(prepared["clauseEvidenceVersion"], 2)
            self.assertEqual(prepared["semanticSchemaVersion"], 1)
            self.assertEqual(prepared["semanticResolverVersion"], 1)

            observation = list_stage_items(project, "observation")["items"][0]
            packet = self._stage_business_payload(
                project, "observation", observation["itemId"],
            )
            semantic = packet["_semanticEvidence"]
            action_ordinal = next(
                index for index, block in enumerate(packet["block_metadata"], 1)
                if block["block_type"] == "stage_direction"
            )
            event_ordinal = next(
                index for index, event in enumerate(semantic["events"], 1)
                if event["blockOrdinal"] == action_ordinal
            )
            shen_yan = next(
                row for row in build_deterministic_seeds(packet)
                if row["name"] == "沈砚"
            )
            wire = {
                "v": 3,
                "k": "observation_delta_v3", "n": [],
                "p": observation["itemId"],
                "h": [{
                    "k": shen_yan["key"],
                    "a": [],
                    "i": [],
                    "m": [action_ordinal],
                    "p": [{"e": [event_ordinal], "m": "direct", "q": []}],
                }],
                "y": [{
                    "k": shen_yan["key"], "c": "character", "b": [action_ordinal],
                }],
                "o": [],
                "f": [],
                "r": [],
                "e": [],
                "x": [],
                "u": [],
                "s": [],
            }
            envelope = {
                "inputSha256": observation["inputSha256"],
                "receipt": wire,
                "timing": {},
            }
            commit_stage_item(
                project, "observation", observation["itemId"], envelope,
            )
            # A byte-identical spool replay must be a no-op for the semantic graph.
            commit_stage_item(
                project, "observation", observation["itemId"], envelope,
            )
            self.assertEqual(advance_stage(project, "exclusion")["items"], [])

            paths = asset_engine_paths(project)
            store = EvidenceStore(paths.run.parent)
            try:
                counts = store.connection.execute(
                    "SELECT "
                    "(SELECT count(*) FROM semantic_spans), "
                    "(SELECT count(*) FROM semantic_assertions), "
                    "(SELECT count(*) FROM semantic_resolutions), "
                    "(SELECT count(*) FROM appearances), "
                    "(SELECT count(*) FROM receipts), "
                    "(SELECT count(*) FROM agent_receipts)"
                ).fetchone()
                self.assertGreaterEqual(counts[0], 2)
                self.assertGreaterEqual(counts[1], 1)
                self.assertGreaterEqual(counts[2], 2)
                self.assertGreaterEqual(counts[3], 1)
                self.assertEqual(counts[4:], (1, 1))
                sequence_count = store.connection.execute(
                    "SELECT count(DISTINCT commit_seq) FROM ("
                    "SELECT commit_seq FROM blocks UNION ALL "
                    "SELECT commit_seq FROM semantic_spans UNION ALL "
                    "SELECT commit_seq FROM semantic_assertions UNION ALL "
                    "SELECT commit_seq FROM semantic_resolutions UNION ALL "
                    "SELECT commit_seq FROM appearances UNION ALL "
                    "SELECT commit_seq FROM receipts UNION ALL "
                    "SELECT commit_seq FROM agent_receipts)"
                ).fetchone()[0]
                self.assertEqual(sequence_count, 1)
                resolved = store.connection.execute(
                    "SELECT status, resolved_values, evidence_text "
                    "FROM resolved_semantic_view "
                    "WHERE predicate = 'SUBJECT_PRESENCE' AND subject_id = ?",
                    [f"{observation['itemId']}:{shen_yan['key']}"],
                ).fetchone()
                self.assertEqual(resolved[0], "SUPPORTED")
                self.assertEqual(resolved[1], ["direct"])
                self.assertIn("沈砚站在门口", resolved[2])
            finally:
                store.close()

    def test_observation_rejects_every_non_v3_receipt_before_semantic_ingestion(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            project = self._project(Path(temporary))
            prepared = prepare_project(project)
            observation = list_stage_items(project, "observation")["items"][0]
            retired_wire = {
                "v": 2,
                "k": "retired_observation_contract",
                "p": observation["itemId"],
            }
            with self.assertRaises(InvalidAgentReceiptError) as raised:
                commit_stage_item(
                    project,
                    "observation",
                    observation["itemId"],
                    {
                        "inputSha256": observation["inputSha256"],
                        "receipt": retired_wire,
                        "timing": {},
                    },
                )
            self.assertEqual(raised.exception.details["stage"], "observation")
            self.assertEqual(raised.exception.details["itemId"], observation["itemId"])
            self.assertTrue(raised.exception.details["repairable"])

            paths = asset_engine_paths(project)
            store = EvidenceStore(paths.run.parent)
            try:
                counts = store.connection.execute(
                    "SELECT "
                    "(SELECT count(*) FROM blocks), "
                    "(SELECT count(*) FROM semantic_spans), "
                    "(SELECT count(*) FROM semantic_assertions), "
                    "(SELECT count(*) FROM semantic_resolutions), "
                    "(SELECT count(*) FROM receipts), "
                    "(SELECT count(*) FROM agent_receipts)"
                ).fetchone()
                self.assertEqual(counts, (0, 0, 0, 0, 0, 0))
                status = store.connection.execute(
                    "SELECT status FROM stage_items "
                    "WHERE run_id = ? AND stage = 'observation' AND item_id = ?",
                    [prepared["runId"], observation["itemId"]],
                ).fetchone()[0]
                self.assertEqual(status, "PENDING")
            finally:
                store.close()

    def test_observation_rejects_internal_presence_conflict_before_stage_barrier(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            project = self._project(Path(temporary))
            prepared = prepare_project(project)
            observation = list_stage_items(project, "observation")["items"][0]
            packet = self._stage_business_payload(
                project, "observation", observation["itemId"],
            )
            action_ordinal = next(
                index for index, block in enumerate(packet["block_metadata"], 1)
                if block["block_type"] == "stage_direction"
            )
            event_ordinal = next(
                index for index, event in enumerate(packet["_semanticEvidence"]["events"], 1)
                if event["blockOrdinal"] == action_ordinal
            )
            shen_yan = next(
                row for row in build_deterministic_seeds(packet)
                if row["name"] == "沈砚"
            )
            wire = {
                "v": 3,
                "k": "observation_delta_v3", "n": [],
                "p": observation["itemId"],
                "h": [{
                    "k": shen_yan["key"], "a": [], "i": [],
                    "m": [action_ordinal],
                    "p": [{"e": [event_ordinal], "m": "direct", "q": []}],
                }],
                "y": [{
                    "k": shen_yan["key"], "c": "character", "b": [action_ordinal],
                }],
                "o": [], "f": [], "r": [], "e": [], "x": [], "u": [],
                # This directly refutes the matching appearance above.  The
                # wire is structurally valid but semantically self-conflicting.
                "s": [{
                    "g": shen_yan["key"], "e": event_ordinal,
                    "p": "presence", "v": "direct", "a": "refute",
                }],
            }
            with self.assertRaises(InvalidAgentReceiptError) as raised:
                commit_stage_item(
                    project, "observation", observation["itemId"], {
                        "inputSha256": observation["inputSha256"],
                        "receipt": wire,
                        "timing": {},
                    },
                )
            self.assertEqual(
                raised.exception.details["reasonCode"], "SEMANTIC_VALIDATION_FAILED",
            )
            self.assertIn("不兼容的语义结论", raised.exception.details["message"])
            self.assertIn("support=[", raised.exception.details["message"])
            self.assertIn("refute=[", raised.exception.details["message"])

            paths = asset_engine_paths(project)
            store = EvidenceStore(paths.run.parent)
            try:
                status = store.connection.execute(
                    "SELECT status FROM stage_items WHERE run_id = ? AND stage = 'observation' "
                    "AND item_id = ?",
                    [prepared["runId"], observation["itemId"]],
                ).fetchone()[0]
                self.assertEqual(status, "PENDING")
                counts = store.connection.execute(
                    "SELECT (SELECT count(*) FROM semantic_assertions), "
                    "(SELECT count(*) FROM agent_receipts)"
                ).fetchone()
                self.assertEqual(counts, (0, 0))
                attempt = store.connection.execute(
                    "SELECT state, error_message FROM agent_receipt_attempts "
                    "WHERE run_id = ? AND stage = 'observation' AND item_id = ?",
                    [prepared["runId"], observation["itemId"]],
                ).fetchone()
                self.assertEqual(attempt[0], "rejected")
                self.assertIn("不兼容的语义结论", attempt[1])
            finally:
                store.close()
            resumed = read_stage_inputs(project, "observation")["items"][0]
            self.assertIn("repairCandidate", resumed)
            self.assertIn("不兼容的语义结论", resumed["repairCandidate"]["error"]["message"])

    def test_wire_v3_rolls_back_semantics_but_keeps_the_raw_spool(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            project = self._project(Path(temporary))
            prepare_project(project)
            observation = list_stage_items(project, "observation")["items"][0]
            packet = self._stage_business_payload(
                project, "observation", observation["itemId"],
            )
            action_ordinal = next(
                index for index, block in enumerate(packet["block_metadata"], 1)
                if block["block_type"] == "stage_direction"
            )
            shen_yan = next(
                row for row in build_deterministic_seeds(packet)
                if row["name"] == "沈砚"
            )
            wire = {
                "v": 3,
                "k": "observation_delta_v3", "n": [],
                "p": observation["itemId"],
                "h": [{
                    "k": shen_yan["key"], "a": [], "i": [],
                    "m": [action_ordinal], "p": [],
                }],
                "y": [{
                    "k": shen_yan["key"], "c": "character", "b": [action_ordinal],
                }],
                "o": [], "f": [], "r": [], "e": [], "x": [], "u": [], "s": [],
            }
            envelope = {
                "inputSha256": observation["inputSha256"],
                "receipt": wire,
                "timing": {},
            }
            with patch.object(
                pipeline_module,
                "_record_agent_receipt",
                side_effect=RuntimeError("fault after semantic ingestion"),
            ):
                with self.assertRaisesRegex(RuntimeError, "fault after semantic ingestion"):
                    commit_stage_item(
                        project, "observation", observation["itemId"], envelope,
                    )

            paths = asset_engine_paths(project)
            self.assertEqual(
                len(list((paths.receipts / "observation").glob("*.json"))),
                1,
            )
            store = EvidenceStore(paths.run.parent)
            try:
                counts = store.connection.execute(
                    "SELECT "
                    "(SELECT count(*) FROM blocks), "
                    "(SELECT count(*) FROM semantic_spans), "
                    "(SELECT count(*) FROM semantic_assertions), "
                    "(SELECT count(*) FROM semantic_resolutions), "
                    "(SELECT count(*) FROM receipts), "
                    "(SELECT count(*) FROM agent_receipts)"
                ).fetchone()
                self.assertEqual(counts, (0, 0, 0, 0, 0, 0))
                status = store.connection.execute(
                    "SELECT status FROM stage_items WHERE stage = 'observation' AND item_id = ?",
                    [observation["itemId"]],
                ).fetchone()[0]
                self.assertEqual(status, "PENDING")
            finally:
                store.close()

            # The exact durable spool can be replayed without changing its payload.
            commit_stage_item(
                project, "observation", observation["itemId"], envelope,
            )
            self.assertEqual(
                read_stage_inputs(project, "observation")["items"][0]["status"],
                "COMMITTED",
            )

    def test_prepare_rejects_a_new_run_when_workbook_exists(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            project = self._project(Path(temporary))
            prepared = prepare_project(project)
            workbook = project / "输出" / "剧本资产制表.xlsx"
            workbook.parent.mkdir(parents=True)
            workbook.write_bytes(b"existing-workbook")
            source = project / "剧本" / "demo.md"
            source.write_text(source.read_text(encoding="utf-8") + "△新增镜头。\n", encoding="utf-8")

            with self.assertRaisesRegex(ValueError, "blocks preparation"):
                prepare_project(project)

            paths = asset_engine_paths(project)
            run = json.loads(paths.run.read_text(encoding="utf-8"))
            self.assertEqual(run["runId"], prepared["runId"])

    def test_new_source_creates_an_isolated_run_without_deleting_the_previous_run(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            project = self._project(Path(temporary))
            first = prepare_project(project)
            first_paths = asset_engine_paths(project)
            first_database = first_paths.database
            self.assertIn(first["runId"], first_paths.run.parts)

            source = project / "剧本" / "demo.md"
            source.write_text(
                source.read_text(encoding="utf-8") + "△远处灯光熄灭。\n",
                encoding="utf-8",
            )
            second = prepare_project(project)
            second_paths = asset_engine_paths(project)

            self.assertNotEqual(first["runId"], second["runId"])
            self.assertTrue(first_database.is_file())
            self.assertTrue(second_paths.database.is_file())
            self.assertIn(second["runId"], second_paths.run.parts)
            current = json.loads(second_paths.current_run.read_text(encoding="utf-8"))
            self.assertEqual(current["runId"], second["runId"])
            self.assertFalse(second_paths.active_run.exists())

    def test_invalid_durable_receipt_is_rejected_and_exposed_only_for_repair(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            project = self._project(Path(temporary))
            prepare_project(project)
            observation = list_stage_items(project, "observation")["items"][0]
            envelope = {
                "inputSha256": observation["inputSha256"],
                "receipt": {},
                "timing": {"agentSeconds": 12.5, "retryCount": 0},
            }
            with self.assertRaises(InvalidAgentReceiptError):
                commit_stage_item(
                    project, "observation", observation["itemId"], envelope,
                )

            replay = read_stage_inputs(project, "observation")["items"][0]
            self.assertEqual(replay["status"], "PENDING")
            self.assertNotIn("cachedReceipt", replay)
            candidate = replay["repairCandidate"]
            self.assertEqual(candidate["inputSha256"], envelope["inputSha256"])
            self.assertEqual(candidate["receipt"], envelope["receipt"])
            self.assertEqual(candidate["timing"], envelope["timing"])
            self.assertEqual(candidate["attempt"]["repairOrdinal"], 0)
            self.assertEqual(candidate["error"]["reasonCode"], "SCHEMA_VALIDATION_FAILED")

            with self.assertRaises(InvalidAgentReceiptError):
                commit_stage_item(
                    project, "observation", observation["itemId"], envelope,
                )
            store = EvidenceStore(asset_engine_paths(project).run.parent)
            try:
                attempts = store.connection.execute(
                    "SELECT state, count(*) FROM agent_receipt_attempts GROUP BY state"
                ).fetchall()
                self.assertEqual(attempts, [("rejected", 1)])
                self.assertEqual(
                    store.connection.execute(
                        "SELECT count(*) FROM agent_receipts"
                    ).fetchone()[0],
                    0,
                )
            finally:
                store.close()

            same_payload_repair = {
                **envelope,
                "attempt": {
                    "attemptGroupId": candidate["attempt"]["attemptGroupId"],
                    "repairOrdinal": 1,
                    "parentPayloadSha256": candidate["attempt"]["payloadSha256"],
                },
            }
            with self.assertRaises(InvalidAgentReceiptError):
                commit_stage_item(
                    project,
                    "observation",
                    observation["itemId"],
                    same_payload_repair,
                )
            latest = read_stage_inputs(project, "observation")["items"][0]
            self.assertEqual(latest["repairCandidate"]["attempt"]["repairOrdinal"], 1)

            exhausted_repair = {
                **envelope,
                "attempt": {
                    "attemptGroupId": candidate["attempt"]["attemptGroupId"],
                    "repairOrdinal": 2,
                    "parentPayloadSha256": candidate["attempt"]["payloadSha256"],
                },
            }
            with self.assertRaises(InvalidAgentReceiptError):
                commit_stage_item(
                    project,
                    "observation",
                    observation["itemId"],
                    exhausted_repair,
                )
            exhausted = read_stage_inputs(project, "observation")["items"][0]
            self.assertEqual(exhausted["repairCandidate"]["attempt"]["repairOrdinal"], 2)
            store = EvidenceStore(asset_engine_paths(project).run.parent)
            try:
                self.assertEqual(
                    store.connection.execute(
                    "SELECT count(*) FROM agent_receipt_attempts "
                    "WHERE state = 'rejected'"
                ).fetchone()[0],
                    3,
                )
                store.connection.execute(
                    "UPDATE stage_items SET status = 'COMMITTED' "
                    "WHERE stage = 'observation' AND item_id = ?",
                    [observation["itemId"]],
                )
            finally:
                store.close()
            committed = read_stage_inputs(project, "observation")["items"][0]
            self.assertEqual(committed["status"], "COMMITTED")
            self.assertNotIn("repairCandidate", committed)

    def test_legacy_receipt_replays_once_then_cannot_reenter_cached_path(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            project = self._project(Path(temporary))
            prepared = prepare_project(project)
            observation = list_stage_items(project, "observation")["items"][0]
            receipt: dict[str, object] = {}
            payload_sha256 = value_sha256(receipt)
            paths = asset_engine_paths(project)
            receipt_directory = paths.receipts / "observation"
            receipt_directory.mkdir(parents=True, exist_ok=True)
            wrapper = {
                "schemaVersion": 1,
                "runId": prepared["runId"],
                "stage": "observation",
                "itemId": observation["itemId"],
                "inputSha256": observation["inputSha256"],
                "payloadSha256": payload_sha256,
                "receipt": receipt,
                "timing": {"agentSeconds": 3.0},
            }
            (receipt_directory / f"{observation['itemId']}.{payload_sha256}.json").write_text(
                json.dumps(wrapper, ensure_ascii=False),
                encoding="utf-8",
            )

            first = read_stage_inputs(project, "observation")["items"][0]
            self.assertIn("cachedReceipt", first)
            self.assertEqual(first["cachedReceipt"]["attempt"]["repairOrdinal"], 0)
            replay_envelope = {
                key: first["cachedReceipt"][key]
                for key in ("inputSha256", "receipt", "timing")
            }
            replay_envelope["attempt"] = {
                key: first["cachedReceipt"]["attempt"][key]
                for key in (
                    "attemptGroupId",
                    "repairOrdinal",
                    "parentPayloadSha256",
                )
            }
            with self.assertRaises(InvalidAgentReceiptError):
                commit_stage_item(
                    project,
                    "observation",
                    observation["itemId"],
                    replay_envelope,
                )

            second = read_stage_inputs(project, "observation")["items"][0]
            self.assertNotIn("cachedReceipt", second)
            self.assertEqual(second["repairCandidate"]["attempt"]["repairOrdinal"], 0)
            third = read_stage_inputs(project, "observation")["items"][0]
            self.assertNotIn("cachedReceipt", third)
            self.assertEqual(
                third["repairCandidate"]["attempt"]["payloadSha256"],
                payload_sha256,
            )

    def test_one_shot_bridge_serializes_a_bounded_invalid_receipt_error(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            project = self._project(Path(temporary))
            prepare_project(project)
            observation = list_stage_items(project, "observation")["items"][0]
            script = (
                Path(__file__).resolve().parents[2]
                / "scripts" / "pipeline" / "asset_engine.py"
            )
            completed = subprocess.run(
                [
                    sys.executable,
                    str(script),
                    str(project),
                    "commit",
                    "observation",
                    observation["itemId"],
                ],
                input=json.dumps({
                    "inputSha256": observation["inputSha256"],
                    "receipt": {},
                    "timing": {},
                }),
                text=True,
                encoding="utf-8",
                capture_output=True,
                timeout=30,
                check=False,
            )
            self.assertNotEqual(completed.returncode, 0)
            prefix = "KA_ASSET_ENGINE_ERROR "
            line = next(
                value for value in completed.stderr.splitlines()
                if value.startswith(prefix)
            )
            error = json.loads(line[len(prefix):])
            self.assertEqual(error["code"], "INVALID_AGENT_RECEIPT")
            self.assertEqual(error["details"]["itemId"], observation["itemId"])
            self.assertEqual(
                set(error["details"]),
                {
                    "stage", "itemId", "inputSha256", "payloadSha256",
                    "reasonCode", "path", "message", "subjectKey", "repairable",
                },
            )

    def test_one_packet_runs_through_formal_publication(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            project = self._project(Path(temporary))
            prepared = prepare_project(project)
            observation = list_stage_items(project, "observation")["items"][0]
            packet = self._stage_business_payload(project, "observation", observation["itemId"])
            semantic = packet["_semanticEvidence"]
            action_ordinal = next(
                index for index, block in enumerate(packet["block_metadata"], 1)
                if block["block_type"] == "stage_direction"
            )
            event_ordinal = next(
                index for index, event in enumerate(semantic["events"], 1)
                if event["blockOrdinal"] == action_ordinal
            )
            shen_yan = next(
                row for row in build_deterministic_seeds(packet)
                if row["name"] == "沈砚"
            )
            wire = {
                "v": 3, "k": "observation_delta_v3", "n": [{
                    "summary": "沈砚出现在门口", "participants": [{"subject": shen_yan["key"], "role": "在场"}],
                    "evidence": [{"block": action_ordinal, "text": packet["block_metadata"][action_ordinal - 1]["source_text"]}],
                }], "p": observation["itemId"],
                "h": [{
                    "k": shen_yan["key"], "a": [], "i": [],
                    "m": [action_ordinal],
                    "p": [{"e": [event_ordinal], "m": "direct", "q": []}],
                }],
                "y": [{
                    "k": shen_yan["key"], "c": "character", "b": [action_ordinal],
                }],
                "o": [],
                "f": [], "r": [], "e": [], "x": [], "u": [], "s": [],
            }
            commit_stage_item(project, "observation", observation["itemId"], {
                "inputSha256": observation["inputSha256"], "receipt": wire,
                "timing": {
                    "agentSeconds": 1.25,
                    "inputTokens": 100,
                    "cachedInputTokens": 40,
                    "cacheWriteInputTokens": 60,
                    "outputTokens": 20,
                    "reasoningOutputTokens": 5,
                },
            })
            projection_path = project / "cache" / "screenplay" / "统计" / "资产拆分概览.json"
            observation_projection = json.loads(projection_path.read_text(encoding="utf-8"))
            self.assertEqual(observation_projection["phase"], "observation")
            self.assertEqual(observation_projection["byType"]["characters"], 1)
            projection_path.unlink()
            resumed_prepare = prepare_project(project)
            rebuilt_projection = json.loads(projection_path.read_text(encoding="utf-8"))
            self.assertTrue(resumed_prepare["resumed"])
            self.assertEqual(rebuilt_projection["runId"], observation_projection["runId"])
            self.assertEqual(rebuilt_projection["byType"], observation_projection["byType"])
            usage = engine_status(project)["timings"]["observation"]
            self.assertEqual(usage["inputTokens"], 100)
            self.assertEqual(usage["cachedInputTokens"], 40)
            self.assertEqual(usage["cacheWriteInputTokens"], 60)
            self.assertEqual(usage["outputTokens"], 20)
            self.assertEqual(usage["reasoningOutputTokens"], 5)
            committed_descriptor = read_stage_inputs(project, "observation")["items"][0]
            self.assertEqual(committed_descriptor["status"], "COMMITTED")
            self.assertNotIn("prompt", committed_descriptor)
            self.assertNotIn("outputSchema", committed_descriptor)
            self.assertNotIn("sdkOutputSchema", committed_descriptor)
            self.assertEqual(advance_stage(project, "exclusion")["items"], [])
            self.assertEqual(advance_stage(project, "identity")["items"], [])
            self.assertTrue(advance_stage(project, "identity")["resumed"])
            materialize_stage(project, "identity")
            self.assertTrue(materialize_stage(project, "identity")["resumed"])
            self.assertEqual(advance_stage(project, "visual")["items"], [])
            materialize_stage(project, "visual")
            advance_stage(project, "narrative")
            for item in read_stage_inputs(project, "narrative")["items"]:
                payload = self._stage_business_payload(project, "narrative", item["itemId"])
                receipt = {"assessments": [{"formId": form["formId"], "level": "general", "status": "assessed",
                    "reason": "当前原文仅交代沈砚在门口。", "tags": [], "focus": "", "evidenceIds": form["evidenceIds"]}
                    for form in payload["forms"]], "links": [], "requestedSceneIds": []}
                commit_stage_item(project, "narrative", item["itemId"], {"inputSha256": item["inputSha256"], "receipt": receipt})
            advance_stage(project, "narrative_context")
            materialize_stage(project, "narrative")
            production = advance_stage(project, "production")["items"]
            self.assertEqual(len(production), 1)
            self.assertEqual(production[0]["status"], "AUTO")
            resumed_production = advance_stage(project, "production")
            self.assertTrue(resumed_production["resumed"])
            self.assertEqual(
                resumed_production["items"][0]["inputSha256"],
                production[0]["inputSha256"],
            )
            materialize_stage(project, "production")
            self.assertTrue(materialize_stage(project, "production")["resumed"])
            defaults = advance_stage(project, "series")["items"]
            self.assertGreaterEqual(len(defaults), 1, "ordinary projects also need semantic default-form judgment")
            with self.assertRaisesRegex(ValueError, "[Dd]efault"):
                publish_project(project)
            for item in read_stage_inputs(project, "series")["items"]:
                payload = self._stage_business_payload(project, "series", item["itemId"])
                self.assertEqual(payload["historicalEntities"], [])
                receipt = {"entityId": item["itemId"], "historicalEntityId": "", "forms": [
                    {"internalAssetId": form["internalAssetId"], "decision": "new", "visualId": "",
                     "referenceVisualId": "", "isDefault": index == 0,
                     "reason": "这是该实体的日常基础形象，非按次数排序。"}
                    for index, form in enumerate(payload["forms"])]}
                commit_stage_item(project, "series", item["itemId"], {"inputSha256": item["inputSha256"], "receipt": receipt})
            materialize_stage(project, "series")
            formal_root = project / "cache" / "screenplay"
            public_before = {
                str(path.relative_to(formal_root)): path.read_bytes()
                for path in formal_root.rglob("*")
                if path.is_file() and path != projection_path
            }
            shadow = publish_project(project, shadow=True)
            self.assertTrue(shadow["shadow"])
            self.assertEqual(shadow["assets"]["characters"], 1)
            shadow_paths = asset_engine_paths(project)
            self.assertFalse(shadow_paths.active_run.exists())
            self.assertTrue((shadow_paths.publication / "bundle.json").is_file())
            identity = json.loads((shadow_paths.publication / "asset-identity-usage.json").read_text(encoding="utf-8"))
            self.assertTrue(identity["assets"][0]["isDefault"])
            self.assertFalse((shadow_paths.publication / "series-usage.json").exists())
            self.assertTrue(
                (shadow_paths.publication / "累计记录" / "角色记录.json").is_file()
            )
            self.assertFalse(
                (project / "cache" / "screenplay" / "累计记录" / "角色记录.json").exists()
            )
            shadow_projection = json.loads(projection_path.read_text(encoding="utf-8"))
            self.assertEqual(shadow_projection["mode"], "candidate")
            self.assertEqual(shadow_projection["phase"], "production")
            public_after = {
                str(path.relative_to(formal_root)): path.read_bytes()
                for path in formal_root.rglob("*")
                if path.is_file() and path != projection_path
            }
            self.assertEqual(public_after, public_before)
            shadow_store = EvidenceStore(shadow_paths.run.parent)
            try:
                self.assertNotIn("published_run_id", shadow_store.meta())
                shadow_checkpoint = shadow_store.connection.execute(
                    "SELECT COUNT(*) FROM run_checkpoints "
                    "WHERE run_id = ? AND checkpoint_key = 'shadow-published'",
                    [shadow["runId"]],
                ).fetchone()[0]
                active_checkpoint = shadow_store.connection.execute(
                    "SELECT COUNT(*) FROM run_checkpoints "
                    "WHERE run_id = ? AND checkpoint_key = 'published'",
                    [shadow["runId"]],
                ).fetchone()[0]
                self.assertEqual(shadow_checkpoint, 1)
                self.assertEqual(active_checkpoint, 0)
            finally:
                shadow_store.close()
            published = publish_project(project)
            self.assertEqual(published["assets"]["characters"], 1)
            published_projection = json.loads(projection_path.read_text(encoding="utf-8"))
            self.assertEqual(published_projection["mode"], "formal")
            self.assertEqual(published_projection["phase"], "published")
            self.assertEqual(published_projection["byType"], published["assets"])
            self.assertTrue((formal_root / "累计记录" / "角色记录.json").is_file())
            narrative_catalog = json.loads((formal_root / "narrative" / "current.json").read_text(encoding="utf-8"))
            self.assertEqual(next(iter(narrative_catalog["assets"].values()))["importance"]["level"], "general")
            self.assertTrue(narrative_catalog["events"])
            self.assertTrue((formal_root / "单集正式结果" / "第001集.json").is_file())
            self.assertFalse((project / "cache" / "asset-engine" / "published").exists())
            progress = json.loads(
                (formal_root / "元数据" / "阅读进度.json").read_text(encoding="utf-8")
            )
            self.assertEqual(progress["status"], "complete")
            self.assertEqual(progress["completedEpisodes"], [1])
            paths = asset_engine_paths(project)
            active = json.loads(paths.active_run.read_text(encoding="utf-8"))
            self.assertEqual(active["runId"], published["runId"])
            self.assertTrue((paths.publication / "bundle.json").is_file())
            self.assertEqual(prepared["runId"], published["runId"])
            delivery_errors: list[str] = []
            delivery = validate_analysis_delivery(
                project, progress["sourceManifest"], delivery_errors,
            )
            self.assertEqual(delivery_errors, [])
            self.assertTrue(delivery.analysis_complete)
            self.assertFalse((formal_root / "单集原文").exists())

            # A crash after checkpointing but before the active pointer switch
            # must remain recoverable even if downstream work now blocks any
            # publication rewrite.
            downstream = formal_root / "视觉规格" / "existing.json"
            downstream.parent.mkdir(parents=True, exist_ok=True)
            downstream.write_text("{}\n", encoding="utf-8")
            paths.active_run.unlink()
            recovered = publish_project(project)
            self.assertTrue(recovered["reused"])
            recovered_active = json.loads(
                paths.active_run.read_text(encoding="utf-8")
            )
            self.assertEqual(recovered_active["runId"], published["runId"])


if __name__ == "__main__":
    unittest.main()
