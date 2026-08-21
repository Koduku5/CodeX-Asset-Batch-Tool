from __future__ import annotations

import unittest

from engine.asset_evidence_compiler.agent_receipt_errors import (
    AgentReceiptViolation,
)
from engine.asset_evidence_compiler.observation_wire_validation import (
    validate_deterministic_ledger,
    validate_wire_subject_references,
)


class ObservationWireValidationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.ledger = {
            "seeds": [{"key": "seed_actor", "memberOfKey": None}],
            "facts": [],
            "relations": [],
        }

    def test_every_wire_subject_reference_requires_a_seed_or_declared_object(self) -> None:
        cases = (
            ({"f": [{"s": "new_missing"}]}, "f[0].s"),
            ({"r": [{"s": "new_missing", "t": "seed_actor"}]}, "r[0].s"),
            ({"r": [{"s": "seed_actor", "t": "new_missing"}]}, "r[0].t"),
            ({"e": [{"s": "new_missing"}]}, "e[0].s"),
            ({"s": [{"g": "new_missing"}]}, "s[0].g"),
        )
        for fragment, path in cases:
            with self.subTest(path=path):
                wire = {"o": [], "f": [], "r": [], "e": [], "s": [], **fragment}
                with self.assertRaises(AgentReceiptViolation) as raised:
                    validate_wire_subject_references(wire, self.ledger)
                self.assertEqual(raised.exception.reason_code, "UNKNOWN_SUBJECT_REFERENCE")
                self.assertEqual(raised.exception.path, path)
                self.assertEqual(raised.exception.subject_key, "new_missing")

    def test_ep054_shape_reports_wire_relation_index_before_expansion(self) -> None:
        relations = [
            {"s": "seed_actor", "t": "seed_actor"}
            for _ in range(6)
        ] + [{"s": "seed_actor", "t": "new_s3_mentioned_org_1"}]
        wire = {"o": [], "f": [], "r": relations, "e": [], "s": []}
        with self.assertRaises(AgentReceiptViolation) as raised:
            validate_wire_subject_references(wire, self.ledger)
        self.assertEqual(raised.exception.path, "r[6].t")
        self.assertNotIn("relations[8]", str(raised.exception))

    def test_seed_and_declared_new_subjects_are_accepted(self) -> None:
        wire = {
            "o": [{"k": "new_visible_prop"}],
            "f": [{"s": "seed_actor"}],
            "r": [{"s": "seed_actor", "t": "new_visible_prop"}],
            "e": [{"s": "new_visible_prop"}],
            "s": [{"g": ""}, {"g": "seed_actor"}],
        }
        validate_wire_subject_references(wire, self.ledger)

    def test_compiler_ledger_dangling_references_are_internal_failures(self) -> None:
        for field, ledger in (
            ("facts[0]", {
                **self.ledger,
                "facts": [{"subjectKey": "missing"}],
            }),
            ("relations[0].targetSubjectKey", {
                **self.ledger,
                "relations": [{
                    "sourceSubjectKey": "seed_actor",
                    "targetSubjectKey": "missing",
                }],
            }),
            ("unknown group", {
                **self.ledger,
                "seeds": [{"key": "seed_actor", "memberOfKey": "missing"}],
            }),
        ):
            with self.subTest(field=field):
                with self.assertRaises(ValueError) as raised:
                    validate_deterministic_ledger(ledger)
                self.assertNotIsInstance(raised.exception, AgentReceiptViolation)


if __name__ == "__main__":
    unittest.main()
