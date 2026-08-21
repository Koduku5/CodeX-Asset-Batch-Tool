from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from engine.asset_evidence_compiler.asset_count_projection import (
    identity_counts,
    observation_counts,
    production_counts,
    visual_counts,
    write_candidate_projection,
    write_formal_projection,
)
from engine.asset_evidence_compiler.store import EvidenceStore


class AssetCountProjectionTest(unittest.TestCase):
    def _store(self, root: Path) -> EvidenceStore:
        store = EvidenceStore(root)
        store.initialize()
        return store

    @staticmethod
    def _subject(
        subject_id: str,
        episode: int,
        domain: str,
        surface: str,
        category: str,
    ) -> list[object]:
        return [
            subject_id, f"EP{episode:03d}-P001", episode, f"EP{episode:03d}-S001",
            domain, surface, surface.casefold(), [], [], [],
            [f"EP{episode:03d}-S001-B0001"], category, "{}", episode,
        ]

    def test_observation_counts_deduplicate_surfaces_and_map_unknown_domains(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            store = self._store(Path(temporary) / "store")
            store.connection.executemany(
                "INSERT INTO local_subjects VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    self._subject("SUB-1", 1, "actor", "沈砚", "character"),
                    self._subject("SUB-2", 2, "actor", "沈砚", "character"),
                    self._subject("SUB-3", 1, "actor", "雾兽", "creature"),
                    self._subject("SUB-4", 1, "actor", "码头工", "extra"),
                    self._subject("SUB-5", 1, "place", "旧码头", "unknown"),
                    self._subject("SUB-6", 1, "object", "怀表", "unknown"),
                    self._subject("SUB-7", 1, "actor", "无名来客", "unknown"),
                ],
            )
            self.assertEqual(observation_counts(store), {
                "characters": 2,
                "creatures": 1,
                "extras": 1,
                "scenes": 1,
                "props": 1,
            })
            store.close()

    def test_resolved_stage_counts_progress_from_entities_to_forms_and_assets(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            store = self._store(Path(temporary) / "store")
            subjects = [
                self._subject("SUB-CHAR", 1, "actor", "沈砚", "character"),
                self._subject("SUB-CREATURE", 1, "actor", "雾兽", "creature"),
                self._subject("SUB-EXTRA", 1, "actor", "码头工", "extra"),
                self._subject("SUB-SCENE", 1, "place", "旧码头", "scene"),
                self._subject("SUB-PROP", 1, "object", "怀表", "prop"),
            ]
            store.connection.executemany(
                "INSERT INTO local_subjects VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                subjects,
            )
            entity_rows = []
            membership_rows = []
            for subject in subjects:
                subject_id, domain, surface = str(subject[0]), str(subject[4]), str(subject[5])
                entity_id = subject_id.replace("SUB", "ENT")
                entity_rows.append([
                    "entity-run", entity_id, domain, surface, [surface], 1, 1,
                    True, True, "solver-v1",
                ])
                membership_rows.append(["entity-run", entity_id, subject_id, "solver-v1"])
            store.connection.executemany(
                "INSERT INTO entities VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", entity_rows,
            )
            store.connection.executemany(
                "INSERT INTO entity_memberships VALUES (?, ?, ?, ?)", membership_rows,
            )
            expected_one_each = {
                "characters": 1, "creatures": 1, "extras": 1, "scenes": 1, "props": 1,
            }
            self.assertEqual(identity_counts(store, entity_run_id="entity-run"), expected_one_each)

            for index, entity in enumerate(entity_rows, 1):
                store.connection.execute(
                    "INSERT INTO forms VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    [
                        "form-run", entity[1], f"FORM-{index}", f"形态{index}", "explicit",
                        True, "[]", [f"EP001-S001-B{index:04d}"], "form-v1",
                    ],
                )
            self.assertEqual(
                visual_counts(store, entity_run_id="entity-run", form_run_id="form-run"),
                expected_one_each,
            )

            for index, route in enumerate(["character", "creature", "extra", "scene", "prop"], 1):
                store.connection.execute(
                    "INSERT INTO production_assets VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    [
                        "production-run", f"ASSET-{index}", f"ENT-{index}", f"ENT-{index}",
                        f"FORM-{index}", route, f"资产{index}", "[]", "[]", "[]", "{}", "{}",
                        "[]", [f"EP001-S001-B{index:04d}"],
                    ],
                )
            self.assertEqual(
                production_counts(store, production_run_id="production-run"), expected_one_each,
            )
            store.close()

    def test_projection_is_run_bound_atomic_and_formal_mode_is_explicit(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            project = Path(temporary) / "project"
            project.mkdir()
            store = self._store(Path(temporary) / "store")
            run = {
                "runId": "AERUN-test",
                "sourceSha256": "a" * 64,
            }
            candidate = write_candidate_projection(
                project, run, store, phase="observation",
                entity_run_id="entity-run", form_run_id="form-run",
                production_run_id="production-run",
            )
            path = project / "cache" / "screenplay" / "统计" / "资产拆分概览.json"
            self.assertEqual(json.loads(path.read_text(encoding="utf-8")), candidate)
            self.assertEqual(candidate["mode"], "candidate")

            formal_counts = {
                "characters": 2, "creatures": 1, "extras": 0, "scenes": 3, "props": 4,
            }
            formal = write_formal_projection(project, run, formal_counts)
            self.assertEqual(formal["mode"], "formal")
            self.assertEqual(formal["phase"], "published")
            self.assertEqual(formal["total"], 10)
            self.assertEqual(json.loads(path.read_text(encoding="utf-8")), formal)
            store.close()


if __name__ == "__main__":
    unittest.main()
