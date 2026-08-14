import json
import hashlib
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
EXTRACT_SCRIPT = ROOT / "engine" / "scripts" / "pipeline" / "extract_screenplay.py"
COREFERENCE_RULES = ROOT / "engine" / "assets" / "剧本分析" / "候选召回规则.json"


def canonical_sha256(value: object) -> str:
    payload = json.dumps(
        value, ensure_ascii=False, sort_keys=True, separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def run_extract(project: Path) -> subprocess.CompletedProcess[str]:
    environment = {
        **os.environ,
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONUTF8": "1",
    }
    return subprocess.run(
        [sys.executable, str(EXTRACT_SCRIPT), str(project)],
        check=False,
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=environment,
    )


class ExtractScreenplayRerunTests(unittest.TestCase):
    def test_rerun_preserves_completed_episode_analysis(self):
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            screenplay = project / "剧本"
            screenplay.mkdir(parents=True)
            marker = project / "scripts" / "pipeline" / "extract_screenplay.py"
            marker.parent.mkdir(parents=True)
            marker.write_text("# project runtime marker\n", encoding="utf-8")
            (screenplay / "第1集.txt").write_text(
                "第1集\n场景一\n角色：对白\n",
                encoding="utf-8",
            )

            first = run_extract(project)
            self.assertEqual(0, first.returncode, first.stderr)
            self.assertEqual([1], json.loads(first.stdout)["episodes"])

            cache = project / "cache" / "screenplay"
            raw_path = cache / "单集原文" / "第001集.json"
            progress_path = cache / "阅读进度.json"
            analysis_path = cache / "单集分析" / "第001集.json"
            original_raw = json.loads(raw_path.read_text(encoding="utf-8"))
            progress = json.loads(progress_path.read_text(encoding="utf-8"))
            pipeline_started_at = progress["pipelineStartedAt"]
            ownership_manifest = json.loads(
                (cache / "screenplay-manifest.json").read_text(encoding="utf-8")
            )
            progress.update(
                {
                    "completedEpisodes": [1],
                    "lastCompletedEpisode": 1,
                    "status": "complete",
                }
            )
            progress_path.write_text(
                f"{json.dumps(progress, ensure_ascii=False, indent=2)}\n",
                encoding="utf-8",
            )
            original_analysis = {
                "assets": {
                    "characters": [],
                    "creatures": [],
                    "extras": [],
                    "scenes": [],
                    "props": [],
                }
            }
            analysis_path.write_text(
                f"{json.dumps(original_analysis, ensure_ascii=False, indent=2)}\n",
                encoding="utf-8",
            )

            second = run_extract(project)

            self.assertEqual(0, second.returncode, second.stderr)
            self.assertEqual([1], json.loads(second.stdout)["episodes"])
            self.assertEqual(original_raw, json.loads(raw_path.read_text(encoding="utf-8")))
            self.assertEqual(
                original_analysis,
                json.loads(analysis_path.read_text(encoding="utf-8")),
            )
            updated_progress = json.loads(progress_path.read_text(encoding="utf-8"))
            self.assertEqual([1], updated_progress["completedEpisodes"])
            self.assertEqual("complete", updated_progress["status"])
            self.assertEqual(pipeline_started_at, updated_progress["pipelineStartedAt"])
            updated_manifest = json.loads(
                (cache / "screenplay-manifest.json").read_text(encoding="utf-8")
            )
            self.assertEqual(ownership_manifest["createdAt"], updated_manifest["createdAt"])
            self.assertEqual(updated_progress["sourceManifest"], updated_manifest["sourceManifest"])
            self.assertFalse((cache / ".pipeline.lock").exists())

            updated_progress["sourceManifest"][0]["sha256"] = "0" * 64
            progress_path.write_text(
                f"{json.dumps(updated_progress, ensure_ascii=False, indent=2)}\n",
                encoding="utf-8",
            )
            rejected = run_extract(project)
            self.assertNotEqual(0, rejected.returncode)
            self.assertIn("manifest 与阅读进度中的来源指纹不一致", rejected.stderr)

    def test_rerun_validates_candidate_checkpoint_without_shared_progress_write(self):
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            screenplay = project / "剧本"
            screenplay.mkdir(parents=True)
            rules_path = project / "assets" / "剧本分析" / "候选召回规则.json"
            rules_path.parent.mkdir(parents=True)
            rules_path.write_bytes(COREFERENCE_RULES.read_bytes())
            marker = project / "scripts" / "pipeline" / "extract_screenplay.py"
            marker.parent.mkdir(parents=True)
            marker.write_text("# project runtime marker\n", encoding="utf-8")
            (screenplay / "第1集.txt").write_text("第1集\n旅人进城。\n", encoding="utf-8")
            self.assertEqual(0, run_extract(project).returncode)
            cache = project / "cache" / "screenplay"
            candidate_path = cache / "候选分析" / "第001集.json"
            candidate_path.write_text('{"checkpoint": true}\n', encoding="utf-8")

            rerun = run_extract(project)

            self.assertEqual(0, rerun.returncode, rerun.stderr)
            progress = json.loads((cache / "阅读进度.json").read_text(encoding="utf-8"))
            self.assertEqual([], progress["candidateCompletedEpisodes"])
            self.assertEqual('{"checkpoint": true}\n', candidate_path.read_text(encoding="utf-8"))

            raw = json.loads((cache / "单集原文" / "第001集.json").read_text(encoding="utf-8"))
            valid_checkpoint = {
                "schemaVersion": 2,
                "rawSha256": canonical_sha256(raw),
                "source": raw["source"],
                "episode": 1,
                "scriptAnalysis": [],
                "candidates": {
                    "characters": [], "creatures": [], "extras": [],
                    "scenes": [], "props": [],
                },
                "exclusions": [],
            }
            candidate_path.write_text(
                f"{json.dumps(valid_checkpoint, ensure_ascii=False, indent=2)}\n",
                encoding="utf-8",
            )

            valid_rerun = run_extract(project)

            self.assertEqual(0, valid_rerun.returncode, valid_rerun.stderr)
            progress = json.loads((cache / "阅读进度.json").read_text(encoding="utf-8"))
            self.assertEqual([1], progress["candidateCompletedEpisodes"])


if __name__ == "__main__":
    unittest.main()
