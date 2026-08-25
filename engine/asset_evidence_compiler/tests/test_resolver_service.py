from __future__ import annotations

import io
import json
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

from engine.asset_evidence_compiler import resolver_service
from engine.asset_evidence_compiler.agent_receipt_errors import (
    AgentReceiptViolation,
    InvalidAgentReceiptError,
)


def request(request_id: str, op: str, **values: object) -> dict[str, object]:
    return {
        "protocolVersion": resolver_service.PROTOCOL_VERSION,
        "requestId": request_id,
        "op": op,
        "stage": values.get("stage"),
        "itemId": values.get("itemId"),
        "inputSha256": values.get("inputSha256"),
        "payload": values.get("payload"),
    }


class ResolverServiceTests(unittest.TestCase):
    def test_multiple_rpc_calls_reuse_one_compilation_and_store_lease(self) -> None:
        opens = 0

        class FakeStore:
            def __init__(self) -> None:
                self.close_count = 0

            def close(self) -> None:
                self.close_count += 1

        store = FakeStore()

        def original_open(project_root: object, *, skills_root: object = None) -> tuple[object, ...]:
            nonlocal opens
            opens += 1
            return (
                Path(project_root), object(), {"runId": "run"}, object(), store,
            )

        def routed_command(
            project_root: object,
            op: str,
            *,
            skills_root: object = None,
            current_opener: object = None,
            **_values: object,
        ) -> dict[str, object]:
            self.assertTrue(callable(current_opener))
            leased = current_opener(
                project_root, skills_root=skills_root
            )[4]
            leased.close()  # public pipeline finally block: a resident no-op
            return {"ok": True, "op": op}

        with patch.object(resolver_service._pipeline, "_open_current", original_open):
            service = resolver_service.ResolverService(Path("."))
            stable_guard = (("source", 100, 200),)
            with patch.object(service.context, "_capture_guard", return_value=stable_guard) as guard:
                with patch.object(resolver_service, "execute_command", side_effect=routed_command):
                    for request_id in ("one", "two", "three"):
                        state, result = service.dispatch(resolver_service._validate_request(
                            request(request_id, "status")
                        ))
                        self.assertEqual(state, "completed")
                        self.assertTrue(result["ok"])
                self.assertEqual(guard.call_count, 4)
            with patch.object(service, "_persist_metrics"):
                service.dispatch(resolver_service._validate_request(request("stop", "shutdown")))

        self.assertEqual(opens, 1)
        self.assertEqual(store.close_count, 1)

    def test_ordinary_request_fails_when_the_cheap_file_guard_changes(self) -> None:
        context = resolver_service.ResidentPipelineContext(Path("."), None)
        context._cached = (Path("."), object(), {"runId": "run"}, object(), object())
        context._cheap_guard = (("source", 100, 200),)
        with patch.object(
            context, "_capture_guard", return_value=(("source", 101, 201),)
        ):
            with self.assertRaisesRegex(ValueError, "path, size or mtime changed"):
                context.execute(
                    "status", stage=None, item_id=None,
                    input_sha256=None, payload=None,
                )

    def test_barrier_rechecks_full_fingerprint_and_proves_fts_sequence(self) -> None:
        class FakeStore:
            def __init__(self, applied: int, authoritative: int) -> None:
                self.applied = applied
                self.authoritative = authoritative

            def ensure_fts_current(self) -> int:
                return self.applied

            def _authoritative_commit_seq(self) -> int:
                return self.authoritative

        context = resolver_service.ResidentPipelineContext(Path("."), None)
        context._cached = (
            Path("."), object(), {"runId": "run"}, object(), FakeStore(17, 17),
        )
        with patch.object(context, "verify_fingerprint") as fingerprint:
            with patch.object(
                resolver_service, "execute_command",
                return_value={"ok": True, "stage": "observation"},
            ):
                result = context.execute(
                    "barrier", stage="observation", item_id=None,
                    input_sha256=None, payload=None,
                )
        fingerprint.assert_called_once_with()
        self.assertEqual(result["ftsCommitSeq"], 17)

        context._cached = (
            Path("."), object(), {"runId": "run"}, object(), FakeStore(16, 17),
        )
        with patch.object(context, "verify_fingerprint"):
            with patch.object(resolver_service, "execute_command", return_value={"ok": True}):
                with self.assertRaisesRegex(RuntimeError, "does not match"):
                    context.execute(
                        "barrier", stage="identity", item_id=None,
                        input_sha256=None, payload=None,
                    )

    def test_publish_rechecks_full_fingerprint(self) -> None:
        context = resolver_service.ResidentPipelineContext(Path("."), None)
        with patch.object(context, "verify_fingerprint") as fingerprint:
            with patch.object(
                resolver_service, "execute_command", return_value={"ok": True}
            ):
                context.execute(
                    "publish", stage=None, item_id=None,
                    input_sha256=None, payload=None,
                )
        fingerprint.assert_called_once_with()

    def test_publish_payload_selects_shadow_and_fails_closed_on_invalid_shapes(self) -> None:
        with patch.object(
            resolver_service, "publish_project", return_value={"ok": True},
        ) as publish:
            resolver_service.execute_command(".", "publish", payload={"mode": "shadow"})
        publish.assert_called_once_with(".", shadow=True, skills_root=None)

        for payload, message in (
            ([], "object payload"),
            ({"mode": "preview"}, "active or shadow"),
            ({"mode": "shadow", "extra": True}, "unknown fields"),
        ):
            with self.subTest(payload=payload):
                with self.assertRaisesRegex(ValueError, message):
                    resolver_service.execute_command(".", "publish", payload=payload)

    def test_barrier_and_shutdown_atomically_flush_aggregated_rpc_metrics(self) -> None:
        target = Path("run-local") / "runtime" / "timings.json"
        writes: list[tuple[Path, dict[str, object]]] = []
        service = resolver_service.ResolverService(
            Path("."), startup_seconds=1.25,
        )
        with patch.object(
            service.context, "execute", return_value={"ok": True}
        ):
            with patch.object(
                service.context, "timing_target",
                return_value=(target, "AERUN-test"),
            ):
                with patch.object(
                    resolver_service._pipeline,
                    "_safe_json_file",
                    return_value={
                        "observationInputViewVersion": 6,
                        "observationWireVersion": 3,
                        "clauseEvidenceVersion": 2,
                        "semanticSchemaVersion": 1,
                        "semanticResolverVersion": 1,
                    },
                ) as read_run, patch.object(
                    resolver_service._pipeline, "_atomic_json",
                    side_effect=lambda path, value: writes.append((path, value)),
                ) as atomic:
                    service.dispatch(resolver_service._validate_request(
                        request("barrier", "barrier", stage="observation")
                    ))
                    first = writes[-1][1]
                    read_run.assert_called_with(Path("run-local") / "run.json")
                    self.assertEqual(first["startupSeconds"], 1.25)
                    self.assertEqual(first["observationInputViewVersion"], 6)
                    self.assertEqual(first["observationWireVersion"], 3)
                    self.assertEqual(first["clauseEvidenceVersion"], 2)
                    self.assertEqual(first["semanticSchemaVersion"], 1)
                    self.assertEqual(first["semanticResolverVersion"], 1)
                    self.assertEqual(first["requests"]["barrier"]["count"], 1)
                    self.assertEqual(first["requests"]["barrier"]["failed"], 0)

                    service.dispatch(resolver_service._validate_request(
                        request("stop", "shutdown")
                    ))
                    final = writes[-1][1]
                    self.assertEqual(final["requests"]["shutdown"]["count"], 1)
                    self.assertGreaterEqual(
                        final["requests"]["shutdown"]["wallSeconds"], 0,
                    )
                    self.assertEqual(atomic.call_count, 2)
                    self.assertTrue(all(path == target for path, _ in writes))

    def test_commit_is_synchronous_and_forwards_the_bound_input_sha(self) -> None:
        digest = "a" * 64
        payload = {"inputSha256": digest, "receipt": {}, "timing": {}}
        service = resolver_service.ResolverService(Path("."))
        with patch.object(resolver_service, "execute_command", return_value={"ok": True}) as execute:
            state, result = service.dispatch(resolver_service._validate_request(
                request(
                    "req-1", "commit", stage="observation", itemId="EP001-P001",
                    inputSha256=digest, payload=payload,
                )
            ))
        self.assertEqual(state, "committed")
        self.assertEqual(result, {"ok": True})
        execute.assert_called_once_with(
            service.context.project_root,
            "commit",
            stage="observation",
            item_id="EP001-P001",
            input_sha256=digest,
            payload=payload,
            skills_root=None,
            current_opener=service.context.open_current,
        )

    def test_execute_commit_rejects_transport_payload_sha_mismatch(self) -> None:
        with self.assertRaisesRegex(ValueError, "do not match"):
            resolver_service.execute_command(
                ".", "commit", stage="observation", item_id="EP001-P001",
                input_sha256="a" * 64,
                payload={"inputSha256": "b" * 64},
            )

    def test_barrier_fails_closed_while_stage_has_pending_items(self) -> None:
        with patch.object(resolver_service, "list_stage_items", return_value={
            "ok": True,
            "runId": "run",
            "stage": "identity",
            "items": [{"itemId": "IDENTITY-1", "status": "PENDING"}],
        }):
            with self.assertRaisesRegex(ValueError, "uncommitted items"):
                resolver_service.execute_command(".", "barrier", stage="identity")

    def test_jsonl_service_survives_request_failure_and_shuts_down_cleanly(self) -> None:
        lines = [
            request("bad", "barrier", stage="identity"),
            request("status", "status"),
            request("stop", "shutdown"),
        ]
        source = io.StringIO("".join(f"{json.dumps(line)}\n" for line in lines))
        sink = io.StringIO()
        with patch.object(resolver_service, "execute_command") as execute:
            execute.side_effect = [ValueError("pending"), {"ok": True, "runId": "run"}]
            resolver_service.serve(".", input_stream=source, output_stream=sink)

        messages = [json.loads(line) for line in sink.getvalue().splitlines()]
        self.assertEqual(messages[0]["event"], "ready")
        self.assertEqual(messages[0]["commitMode"], "synchronous")
        self.assertFalse(messages[1]["ok"])
        self.assertEqual(messages[1]["requestId"], "bad")
        self.assertTrue(messages[2]["ok"])
        self.assertEqual(messages[2]["result"]["runId"], "run")
        self.assertTrue(messages[3]["result"]["shutdown"])

    def test_jsonl_service_emits_structured_invalid_receipt_details(self) -> None:
        violation = AgentReceiptViolation(
            reason_code="UNKNOWN_SUBJECT_REFERENCE",
            path="r[6].t",
            subject_key="new_s3_mentioned_org_1",
            message="r[6].t 引用了未声明主体 new_s3_mentioned_org_1",
        )
        failure = InvalidAgentReceiptError(
            stage="observation",
            item_id="EP054-P001",
            input_sha256="a" * 64,
            payload_sha256="b" * 64,
            violation=violation,
        )
        source = io.StringIO(
            json.dumps(request(
                "bad-receipt",
                "commit",
                stage="observation",
                itemId="EP054-P001",
                inputSha256="a" * 64,
                payload={
                    "inputSha256": "a" * 64,
                    "receipt": {},
                    "timing": {},
                },
            )) + "\n"
            + json.dumps(request("stop", "shutdown")) + "\n"
        )
        sink = io.StringIO()
        with patch.object(resolver_service, "execute_command", side_effect=[failure]):
            resolver_service.serve(".", input_stream=source, output_stream=sink)

        messages = [json.loads(line) for line in sink.getvalue().splitlines()]
        error = messages[1]["error"]
        self.assertEqual(error["code"], "INVALID_AGENT_RECEIPT")
        self.assertEqual(error["details"]["itemId"], "EP054-P001")
        self.assertEqual(error["details"]["path"], "r[6].t")
        self.assertEqual(
            error["details"]["message"],
            "r[6].t 引用了未声明主体 new_s3_mentioned_org_1",
        )
        self.assertEqual(
            error["details"]["subjectKey"],
            "new_s3_mentioned_org_1",
        )

    def test_asset_engine_serve_real_process_emits_ready_and_accepts_shutdown(self) -> None:
        repository_root = Path(__file__).resolve().parents[3]
        script = repository_root / "engine" / "scripts" / "pipeline" / "asset_engine.py"
        shutdown = request("real-process-stop", "shutdown")
        completed = subprocess.run(
            [sys.executable, str(script), str(repository_root), "serve"],
            input=f"{json.dumps(shutdown)}\n",
            text=True,
            encoding="utf-8",
            capture_output=True,
            timeout=30,
            check=False,
        )
        self.assertEqual(completed.returncode, 0, completed.stderr)
        messages = [json.loads(line) for line in completed.stdout.splitlines()]
        self.assertEqual(len(messages), 2)
        self.assertEqual(messages[0]["event"], "ready")
        self.assertEqual(messages[0]["protocolVersion"], resolver_service.PROTOCOL_VERSION)
        self.assertEqual(messages[0]["commitMode"], "synchronous")
        self.assertIsInstance(messages[0]["startupSeconds"], (int, float))
        self.assertGreaterEqual(messages[0]["startupSeconds"], 0)
        self.assertEqual(messages[1]["requestId"], "real-process-stop")
        self.assertTrue(messages[1]["ok"])
        self.assertTrue(messages[1]["result"]["shutdown"])


if __name__ == "__main__":
    unittest.main()
