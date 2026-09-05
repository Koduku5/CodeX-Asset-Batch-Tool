from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

import duckdb
from jsonschema import Draft202012Validator

from engine.asset_evidence_compiler.clause_evidence import compile_packet_semantics
from engine.asset_evidence_compiler.semantic_contract import SEMANTIC_SCHEMA_VERSION
from engine.asset_evidence_compiler.ingestion import ingest_receipt
from engine.asset_evidence_compiler.observation_delta_v3 import (
    observation_delta_v3_schema,
    rehydrate_delta_v3_receipt,
)
from engine.asset_evidence_compiler.semantic_resolver import (
    resolve_semantic_assertions,
)
from engine.asset_evidence_compiler.semantic_reconciliation import (
    refresh_semantic_resolutions,
)
from engine.asset_evidence_compiler.store import EvidenceStore


BLOCK_ID = "EP001-S001-B0001"
EVENT_ID = f"{BLOCK_ID}:C001:E001"


def _semantic(*assertions: dict) -> dict:
    return {
        "events": [{
            "eventId": EVENT_ID,
            "spanId": EVENT_ID,
            "blockId": BLOCK_ID,
            "blockOrdinal": 1,
        }],
        "assertions": list(assertions),
    }


def _assertion(
    value: str,
    *,
    predicate: str = "SUBJECT_PRESENCE",
    authority: str = "ADVISORY",
    stance: str = "SUPPORT",
    subject: str | None = "subject",
    producer: str = "LOCAL_RULE",
    ordinal: int = 1,
) -> dict:
    return {
        "assertionId": f"{EVENT_ID}:{producer.lower()}:A{ordinal:03d}",
        "spanId": EVENT_ID,
        "eventId": EVENT_ID,
        "subjectKey": subject,
        "producer": producer,
        "authority": authority,
        "predicate": predicate,
        "value": value,
        "stance": stance,
        "producerVersion": "test-v1",
    }


class SemanticResolverTest(unittest.TestCase):
    def test_decisive_presence_overrides_advisory_with_provenance(self) -> None:
        local = _assertion("direct")
        agent = _assertion(
            "voice_only", authority="DECISIVE", producer="AGENT", ordinal=2,
        )
        rows = resolve_semantic_assertions(_semantic(local, agent), [local, agent])
        result = next(row for row in rows if row["predicate"] == "SUBJECT_PRESENCE")
        self.assertEqual(result["status"], "SUPPORTED")
        self.assertEqual(result["resolvedValues"], ["voice_only"])
        self.assertEqual(result["overriddenAssertionIds"], [local["assertionId"]])

    def test_refute_removes_advisory_instead_of_silently_restoring_it(self) -> None:
        local = _assertion("direct")
        refute = _assertion(
            "direct", authority="DECISIVE", stance="REFUTE",
            producer="AGENT", ordinal=2,
        )
        rows = resolve_semantic_assertions(_semantic(local, refute), [local, refute])
        result = next(row for row in rows if row["predicate"] == "SUBJECT_PRESENCE")
        self.assertEqual(result["status"], "REFUTED")
        self.assertEqual(result["resolvedValues"], [])
        self.assertIn(local["assertionId"], result["overriddenAssertionIds"])

    def test_decisive_support_audits_an_overridden_advisory_refutation(self) -> None:
        advisory_refute = _assertion("direct", stance="REFUTE")
        decisive = _assertion(
            "direct", producer="AGENT", authority="DECISIVE", ordinal=2,
        )
        rows = resolve_semantic_assertions(
            _semantic(advisory_refute, decisive), [advisory_refute, decisive],
        )
        result = next(row for row in rows if row["predicate"] == "SUBJECT_PRESENCE")
        self.assertEqual(result["status"], "SUPPORTED")
        self.assertEqual(result["resolvedValues"], ["direct"])
        self.assertIn(
            advisory_refute["assertionId"], result["overriddenAssertionIds"],
        )

    def test_equal_authority_support_and_refute_is_a_conflict(self) -> None:
        support = _assertion("direct")
        refute = _assertion("direct", stance="REFUTE", ordinal=2)
        rows = resolve_semantic_assertions(
            _semantic(support, refute), [support, refute],
        )
        result = next(row for row in rows if row["predicate"] == "SUBJECT_PRESENCE")
        self.assertEqual(result["status"], "CONFLICT")
        self.assertEqual(result["resolvedValues"], [])

    def test_hard_event_delivery_conflicts_with_subject_scoped_agent(self) -> None:
        hard = _assertion(
            "off_screen", predicate="DELIVERY", authority="HARD",
            subject=None, producer="PARSER_RULE",
        )
        agent = _assertion(
            "in_scene", predicate="DELIVERY", authority="DECISIVE",
            subject="subject", producer="AGENT", ordinal=2,
        )
        rows = resolve_semantic_assertions(_semantic(hard, agent), [hard, agent])
        scoped = next(
            row for row in rows
            if row["predicate"] == "DELIVERY" and row["subjectKey"] == "subject"
        )
        self.assertEqual(scoped["status"], "CONFLICT")

    def test_off_screen_parser_delivery_accepts_a_decisive_semantic_refinement(self) -> None:
        hard = _assertion(
            "off_screen", predicate="DELIVERY", authority="HARD",
            subject=None, producer="PARSER_RULE",
        )
        agent = _assertion(
            "internal_monologue", predicate="DELIVERY", authority="DECISIVE",
            subject="subject", producer="AGENT", ordinal=2,
        )
        rows = resolve_semantic_assertions(_semantic(hard, agent), [hard, agent])
        scoped = next(
            row for row in rows
            if row["predicate"] == "DELIVERY" and row["subjectKey"] == "subject"
        )
        self.assertEqual(scoped["status"], "SUPPORTED")
        self.assertEqual(scoped["resolvedValues"], ["internal_monologue"])
        self.assertEqual(scoped["reasonCode"], "decisive_refinement")
        self.assertIn(hard["assertionId"], scoped["overriddenAssertionIds"])

    def test_voice_over_parser_delivery_accepts_a_system_voice_refinement(self) -> None:
        hard = _assertion(
            "voice_over", predicate="DELIVERY", authority="HARD",
            subject=None, producer="PARSER_RULE",
        )
        agent = _assertion(
            "system_voice", predicate="DELIVERY", authority="DECISIVE",
            subject="subject", producer="AGENT", ordinal=2,
        )
        rows = resolve_semantic_assertions(_semantic(hard, agent), [hard, agent])
        scoped = next(
            row for row in rows
            if row["predicate"] == "DELIVERY" and row["subjectKey"] == "subject"
        )
        self.assertEqual(scoped["status"], "SUPPORTED")
        self.assertEqual(scoped["resolvedValues"], ["system_voice"])

    def test_visual_presence_dominates_a_lower_fidelity_voice_only_support(self) -> None:
        direct = _assertion(
            "direct", authority="DECISIVE", producer="AGENT", ordinal=1,
        )
        voice = _assertion(
            "voice_only", authority="DECISIVE", producer="AGENT", ordinal=2,
        )
        rows = resolve_semantic_assertions(_semantic(direct, voice), [direct, voice])
        result = next(row for row in rows if row["predicate"] == "SUBJECT_PRESENCE")
        self.assertEqual(result["status"], "SUPPORTED")
        self.assertEqual(result["resolvedValues"], ["direct"])
        self.assertIn(voice["assertionId"], result["overriddenAssertionIds"])

    def test_persisted_resolutions_refresh_without_replaying_receipts(self) -> None:
        connection = duckdb.connect(":memory:")
        self.addCleanup(connection.close)
        connection.execute(
            "CREATE TABLE semantic_spans "
            "(span_id VARCHAR, span_kind VARCHAR, commit_seq BIGINT)"
        )
        connection.execute(
            "CREATE TABLE semantic_assertions "
            "(assertion_id VARCHAR, span_id VARCHAR, subject_id VARCHAR, "
            "predicate VARCHAR, value VARCHAR, stance VARCHAR, producer VARCHAR, "
            "authority VARCHAR, producer_version VARCHAR)"
        )
        connection.execute(
            "CREATE TABLE semantic_resolutions "
            "(event_id VARCHAR, scope_key VARCHAR, subject_id VARCHAR, "
            "predicate VARCHAR, status VARCHAR, resolved_values VARCHAR[], "
            "support_assertion_ids VARCHAR[], refute_assertion_ids VARCHAR[], "
            "overridden_assertion_ids VARCHAR[], reason_code VARCHAR, "
            "resolver_version INTEGER, commit_seq BIGINT)"
        )
        connection.execute(
            "INSERT INTO semantic_spans VALUES (?, 'EVENT', 7)", [EVENT_ID],
        )
        connection.executemany(
            "INSERT INTO semantic_assertions VALUES (?, ?, ?, 'DELIVERY', ?, "
            "'SUPPORT', ?, ?, 'test-v1')",
            [
                ("parser", EVENT_ID, None, "off_screen", "PARSER_RULE", "HARD"),
                ("agent", EVENT_ID, "subject", "internal_monologue", "AGENT", "DECISIVE"),
            ],
        )
        connection.execute(
            "INSERT INTO semantic_resolutions VALUES (?, 'subject', 'subject', "
            "'DELIVERY', 'CONFLICT', [], ['parser', 'agent'], [], [], "
            "'incompatible_assertions', 1, 7)",
            [EVENT_ID],
        )

        refresh_semantic_resolutions(connection)

        row = connection.execute(
            "SELECT status, resolved_values, reason_code, commit_seq "
            "FROM semantic_resolutions WHERE scope_key = 'subject'",
        ).fetchone()
        self.assertEqual(row, (
            "SUPPORTED", ["internal_monologue"], "decisive_refinement", 7,
        ))

    def test_modalities_are_independent_multi_value_claims(self) -> None:
        visual = _assertion(
            "visual", predicate="EVENT_MODALITY", subject=None, ordinal=1,
        )
        audio = _assertion(
            "audio", predicate="EVENT_MODALITY", subject=None, ordinal=2,
        )
        rows = resolve_semantic_assertions(_semantic(visual, audio), [visual, audio])
        result = next(row for row in rows if row["predicate"] == "EVENT_MODALITY")
        self.assertEqual(result["status"], "SUPPORTED")
        self.assertEqual(result["resolvedValues"], ["audio", "visual"])

    def test_v3_schema_rehydration_and_typed_ingestion_share_one_sequence(self) -> None:
        source = "观察员的声音从门外传来。"
        packet = {
            "packet_id": "EP001-P001",
            "episode": 1,
            "scene_ids": ["EP001-S001"],
            "block_ids": [BLOCK_ID],
            "text": f"[{BLOCK_ID}]{source}",
        }
        semantic = compile_packet_semantics([{
            "block_id": BLOCK_ID,
            "block_type": "action",
            "source_text": source,
            "direction_text": source,
            "semantic_source_start": 0,
            "semantic_source_end": len(source),
            "visibility_semantics": "audio_only",
        }])
        wire = {
            "v": 3,
            "k": "observation_delta_v3", "n": [],
            "p": "EP001-P001",
            "h": [],
            "y": [],
            "o": [{
                "k": "new_observer",
                "d": "actor",
                "n": "观察员",
                "c": "extra",
                "a": [],
                "i": [],
                "m": [1],
                "p": [{"e": [1], "m": "direct", "q": []}],
            }],
            "f": [],
            "r": [],
            "e": [],
            "x": [],
            "u": [],
            "s": [],
        }
        Draft202012Validator(observation_delta_v3_schema(packet, semantic)).validate(wire)
        resolved = rehydrate_delta_v3_receipt(wire, packet, semantic=semantic)
        self.assertEqual(len(resolved.receipt["presences"]), 1)
        self.assertEqual(resolved.receipt["presences"][0]["presenceMode"], "direct")

        with tempfile.TemporaryDirectory() as temporary:
            store = EvidenceStore(Path(temporary))
            store.initialize()
            legacy_tables = {
                row[0] for row in store.connection.execute(
                    "SELECT table_name FROM information_schema.tables "
                    "WHERE table_schema = 'main'"
                ).fetchall()
            }
            self.assertNotIn("semantic_spans", legacy_tables)
            store.initialize_semantic_schema(SEMANTIC_SCHEMA_VERSION)
            sequence = store.next_commit_seq()
            report = ingest_receipt(
                store,
                receipt=resolved.receipt,
                packet=packet,
                source_sha256="source-sha",
                semantic=resolved.semantic,
                semantic_assertions=resolved.assertions,
                semantic_resolutions=resolved.resolutions,
                agent_provenance={
                    "runId": "run",
                    "stage": "observation",
                    "itemId": "EP001-P001",
                    "inputSha256": "a" * 64,
                    "payloadSha256": "b" * 64,
                },
                commit_seq=sequence,
            )
            self.assertEqual(report.commit_seq, sequence)
            counts = store.connection.execute(
                "SELECT "
                "(SELECT count(*) FROM semantic_spans), "
                "(SELECT count(*) FROM semantic_assertions), "
                "(SELECT count(*) FROM semantic_resolutions), "
                "(SELECT count(*) FROM resolved_semantic_view)"
            ).fetchone()
            self.assertGreaterEqual(counts[0], 2)
            self.assertGreaterEqual(counts[1], 1)
            self.assertGreaterEqual(counts[2], 2)
            self.assertGreaterEqual(counts[3], 2)
            sequences = store.connection.execute(
                "SELECT count(DISTINCT commit_seq) FROM ("
                "SELECT commit_seq FROM blocks UNION ALL "
                "SELECT commit_seq FROM semantic_spans UNION ALL "
                "SELECT commit_seq FROM semantic_assertions UNION ALL "
                "SELECT commit_seq FROM semantic_resolutions UNION ALL "
                "SELECT commit_seq FROM appearances)"
            ).fetchone()[0]
            self.assertEqual(sequences, 1)
            store.close()


if __name__ == "__main__":
    unittest.main()
