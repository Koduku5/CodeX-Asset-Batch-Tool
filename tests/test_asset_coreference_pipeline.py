import json
import hashlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
ENGINE_SCRIPTS = ROOT / "engine" / "scripts"
ENGINE_ASSETS = ROOT / "engine" / "assets"
CATEGORIES = ("characters", "creatures", "extras", "scenes", "props")


def canonical_sha256(value):
    payload = json.dumps(
        value, ensure_ascii=False, sort_keys=True, separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def candidate(name, episode, *, category="characters", aliases=(), links=(), speaking=False):
    block_id = f"EP{episode:04d}-B00001"
    record = {
        "proposedName": name,
        "aliases": list(aliases),
        "scriptSetting": f"第{episode}集出现{name}，右脸留有刀疤。",
        "mentions": [{
            "surface": name, "sceneAnchorBlockId": block_id,
            "presence": "speaking" if speaking else "visible",
            "evidenceBlockIds": [block_id],
        }],
        "explicitIdentityLinks": [{
            "relation": relation, "targetText": target, "evidenceBlockIds": [block_id],
        } for relation, target in links],
        "firstRequiredOrder": 1,
    }
    if category in {"characters", "creatures", "extras"}:
        record["faction"] = "江湖｜未知"
    groups = {key: [] for key in CATEGORIES}
    groups[category].append(record)
    return {
        "source": "长剧.txt", "episode": episode, "scriptAnalysis": [],
        "candidates": groups, "exclusions": [],
    }


def decision_for(case, ids, *, canonical_id=None, canonical_name=None, forms=None):
    by_id = {item["candidateId"]: item for item in case["candidates"]}
    canonical_id = canonical_id or ids[0]
    canonical_name = canonical_name or by_id[canonical_id]["proposedName"]

    def evidence(member_ids):
        return [next(
            item["blockId"]
            for candidate_id in member_ids
            for item in by_id[candidate_id]["evidence"]
        )]

    return {
        "caseId": case["caseId"],
        "entities": [{
            "candidateIds": ids,
            "canonicalCandidateId": canonical_id,
            "canonicalName": canonical_name,
            "supportingEvidenceIds": evidence(ids),
            "visualForms": [{
                "candidateIds": form_ids,
                "canonicalCandidateId": form_ids[0],
                "canonicalName": by_id[form_ids[0]]["proposedName"],
                "supportingEvidenceIds": evidence(form_ids),
            } for form_ids in (forms or [ids])],
        }],
        "uncertainCandidates": [],
    }


def uncertain_decision_for(case):
    return {
        "caseId": case["caseId"],
        "entities": [],
        "uncertainCandidates": [{
            "candidateId": item["candidateId"],
            "supportingEvidenceIds": [item["evidence"][0]["blockId"]],
        } for item in case["candidates"]],
    }


class CoreferencePipelineIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        shutil.copytree(ENGINE_SCRIPTS, self.root / "scripts")
        shutil.copytree(ENGINE_ASSETS, self.root / "assets")
        (self.root / "剧本").mkdir()
        (self.root / "剧本" / "长剧.txt").write_text("长距离身份测试\n", encoding="utf-8")
        self.cache = self.root / "cache"
        for directory in ("单集原文", "候选分析", "身份案件", "身份回执", "单集分析", "累计记录"):
            (self.cache / directory).mkdir(parents=True, exist_ok=True)
        source_bytes = (self.root / "剧本" / "长剧.txt").read_bytes()
        source_manifest = [{
            "name": "长剧.txt", "size": len(source_bytes),
            "sha256": hashlib.sha256(source_bytes).hexdigest(),
        }]
        episodes = [1, 18, 19]
        texts = {
            1: "右脸有刀疤的旅人开口问路。",
            18: "疤脸男人右面颊伤痕清晰可见。",
            19: "韩烈摘下面具，众人认出疤脸男人就是他。",
        }
        episode_manifest = []
        for episode, text in texts.items():
            raw = {
                "source": "长剧.txt", "episode": episode, "title": f"第{episode}集",
                "effectiveParagraphs": 1, "paragraphs": [text],
                "blocks": [{
                    "blockId": f"EP{episode:04d}-B00001",
                    "paragraphIndex": 1, "text": text,
                }],
            }
            (self.cache / "单集原文" / f"第{episode:03d}集.json").write_text(
                json.dumps(raw, ensure_ascii=False), encoding="utf-8",
            )
            episode_manifest.append({"episode": episode, "sha256": canonical_sha256(raw)})
        (self.cache / "阅读进度.json").write_text(json.dumps({
            "sources": ["长剧.txt"], "sourceManifest": source_manifest,
            "episodeManifest": episode_manifest, "discoveredEpisodes": episodes,
            "completedEpisodes": [], "analysisProtocolVersion": 2,
            "candidateCompletedEpisodes": [], "activeEpisodes": [],
            "coreferenceStatus": "not_started", "status": "ready",
        }, ensure_ascii=False), encoding="utf-8")

    def tearDown(self):
        self.temporary.cleanup()

    def run_script_process(self, name, *arguments, payload=None):
        process = subprocess.run(
            [sys.executable, str(self.root / "scripts" / "pipeline" / name), str(self.root), *arguments],
            input=None if payload is None else json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            capture_output=True, timeout=20, check=False,
        )
        return process

    def run_script(self, name, *arguments, payload=None):
        process = self.run_script_process(name, *arguments, payload=payload)
        stderr = process.stderr.decode("utf-8", errors="replace")
        self.assertEqual(0, process.returncode, stderr)
        return json.loads(process.stdout.decode("utf-8"))

    def test_long_distance_case_decision_and_atomic_formal_publication(self):
        supplied = {
            1: candidate("旅人", 1, category="extras", speaking=True),
            18: candidate("疤脸男人", 18),
            19: candidate("韩烈", 19, aliases=("疤脸男人",), links=(("same_as", "疤脸男人"),)),
        }
        for episode, analysis in supplied.items():
            self.run_script("write_episode_candidates.py", str(episode), payload=analysis)
        inspected = self.run_script("inspect_episode_candidates.py")
        self.assertEqual([1, 18, 19], inspected["completedEpisodes"])
        prepared = self.run_script("prepare_asset_coreference.py")
        self.assertEqual(1, len(prepared["cases"]))
        case_id = prepared["cases"][0]["caseId"]
        self.assertRegex(prepared["cases"][0]["caseSha256"], r"^[0-9a-f]{64}$")
        case = json.loads((self.cache / "身份案件" / f"{case_id}.json").read_text(encoding="utf-8"))
        ids = [item["candidateId"] for item in case["candidates"]]
        self.run_script("write_coreference_decision.py", case_id, payload=decision_for(
            case, ids, canonical_id=ids[-1], canonical_name="韩烈",
        ))
        resumed = self.run_script("prepare_asset_coreference.py")
        self.assertEqual([case_id], resumed["completedCaseIds"])
        receipt = self.run_script("finalize_asset_coreference.py")
        self.assertEqual(1, receipt["formalAssetCount"])
        characters = json.loads(
            (self.cache / "累计记录" / "角色记录.json").read_text(encoding="utf-8")
        )
        self.assertEqual("CHAR-001-EP1", characters[0]["assetId"])
        self.assertEqual("ENTITY-000001", characters[0]["entityId"])
        self.assertEqual("韩烈", characters[0]["assetName"])
        statistics = json.loads(
            (self.cache / "角色出场统计.json").read_text(encoding="utf-8")
        )["records"][0]
        self.assertEqual((3, 3, 1), (
            statistics["episodeCount"], statistics["sceneCount"],
            statistics["speakingSceneCount"],
        ))
        ledger = json.loads(
            (self.cache / "角色出场统计来源.json").read_text(encoding="utf-8")
        )
        self.assertEqual(1, ledger["version"])
        self.assertEqual(3, len(ledger["contributions"]))
        self.assertEqual(
            {"ENTITY-000001"},
            {item["entityId"] for item in ledger["contributions"]},
        )
        self.assertEqual(
            {None}, {item["pendingId"] for item in ledger["contributions"]},
        )
        progress = json.loads((self.cache / "阅读进度.json").read_text(encoding="utf-8"))
        self.assertEqual("complete", progress["status"])
        self.assertEqual([1, 18, 19], progress["completedEpisodes"])

    def test_uncertain_subjects_are_kept_in_private_ledger_only(self):
        supplied = {
            1: candidate("旅人", 1, category="extras", speaking=True),
            18: candidate("疤脸男人", 18),
            19: candidate("韩烈", 19, aliases=("疤脸男人",)),
        }
        for episode, analysis in supplied.items():
            self.run_script("write_episode_candidates.py", str(episode), payload=analysis)
        prepared = self.run_script("prepare_asset_coreference.py")
        self.assertEqual(1, len(prepared["cases"]))
        case_id = prepared["cases"][0]["caseId"]
        case = json.loads(
            (self.cache / "身份案件" / f"{case_id}.json").read_text(encoding="utf-8")
        )
        self.run_script(
            "write_coreference_decision.py",
            case_id,
            payload=uncertain_decision_for(case),
        )

        receipt = self.run_script("finalize_asset_coreference.py")

        self.assertEqual(0, receipt["formalAssetCount"])
        self.assertEqual(3, receipt["pendingCount"])
        ledger = json.loads(
            (self.cache / "角色出场统计来源.json").read_text(encoding="utf-8")
        )
        contributions = ledger["contributions"]
        self.assertEqual(3, len(contributions))
        self.assertTrue(all(item["entityId"] is None for item in contributions))
        self.assertTrue(all(item["pendingId"] for item in contributions))
        self.assertEqual(3, len({item["pendingId"] for item in contributions}))
        self.assertEqual(
            [],
            json.loads(
                (self.cache / "角色出场统计.json").read_text(encoding="utf-8")
            )["records"],
        )

    def test_same_entity_new_visual_form_is_published_as_two_asset_ids(self):
        supplied = {
            1: candidate("旅人", 1, speaking=True),
            18: candidate("疤脸男人", 18),
            19: candidate("韩烈·战损形态", 19, aliases=("疤脸男人",), links=(("same_as", "疤脸男人"),)),
        }
        for episode, analysis in supplied.items():
            self.run_script("write_episode_candidates.py", str(episode), payload=analysis)
        prepared = self.run_script("prepare_asset_coreference.py")
        self.assertEqual(1, len(prepared["cases"]))
        case_id = prepared["cases"][0]["caseId"]
        case = json.loads((self.cache / "身份案件" / f"{case_id}.json").read_text(encoding="utf-8"))
        ids = [item["candidateId"] for item in case["candidates"]]
        self.run_script("write_coreference_decision.py", case_id, payload=decision_for(
            case,
            ids,
            canonical_id=ids[-1],
            canonical_name="韩烈·战损形态",
            forms=[ids[:2], [ids[-1]]],
        ))

        receipt = self.run_script("finalize_asset_coreference.py")

        self.assertEqual(1, receipt["entityCount"])
        self.assertEqual(2, receipt["visualFormCount"])
        characters = json.loads(
            (self.cache / "累计记录" / "角色记录.json").read_text(encoding="utf-8")
        )
        self.assertEqual(2, len(characters))
        self.assertEqual(1, len({item["entityId"] for item in characters}))
        self.assertEqual(2, len({item["assetId"] for item in characters}))
        early = next(item for item in characters if item["firstRequiredEpisode"] == 1)
        late = next(item for item in characters if item["firstRequiredEpisode"] == 19)
        self.assertIn("第1集出现旅人", early["scriptSetting"])
        self.assertNotIn("第19集出现韩烈", early["scriptSetting"])
        self.assertIn("第19集出现韩烈", late["scriptSetting"])
        self.assertNotIn("第1集出现旅人", late["scriptSetting"])
        statistics = json.loads(
            (self.cache / "角色出场统计.json").read_text(encoding="utf-8")
        )["records"]
        self.assertEqual(1, len(statistics))
        self.assertEqual(2, len(statistics[0]["assetIds"]))

    def test_parallel_progress_tracks_active_episodes_and_coreference_counts(self):
        script = "update_parallel_analysis_progress.py"
        self.run_script(script, "candidate-sync", payload={"completedEpisodes": []})
        self.run_script(script, "candidate-start", "1")
        # The adaptive pool retries the whole episode task after a 429, so an
        # already-active episode may legitimately report candidate-start again.
        self.run_script(script, "candidate-start", "1")
        self.run_script(script, "candidate-start", "18")
        self.run_script(script, "candidate-complete", "1")

        completed_restart = self.run_script_process(script, "candidate-start", "1")
        self.assertNotEqual(0, completed_restart.returncode)

        progress = json.loads((self.cache / "阅读进度.json").read_text(encoding="utf-8"))
        self.assertEqual("candidate_extraction", progress["analysisPhase"])
        self.assertEqual([1], progress["candidateCompletedEpisodes"])
        self.assertEqual([18], progress["activeEpisodes"])
        self.assertEqual("in_progress", progress["status"])

        self.run_script(script, "candidate-complete", "18")
        self.run_script(script, "candidate-start", "19")
        self.run_script(script, "candidate-complete", "19")
        self.run_script(script, "coreference-preparing")
        self.run_script(script, "coreference-resolving", "2", "1")
        self.run_script(script, "case-complete", "2")
        self.run_script(script, "finalizing")

        progress = json.loads((self.cache / "阅读进度.json").read_text(encoding="utf-8"))
        self.assertEqual("finalizing", progress["analysisPhase"])
        self.assertEqual([], progress["activeEpisodes"])
        self.assertEqual(2, progress["coreferenceCompletedCaseCount"])
        self.assertEqual(2, progress["coreferenceCaseTotal"])
        self.assertEqual("finalizing", progress["coreferenceStatus"])

    def test_parallel_progress_rejects_coreference_before_candidate_barrier(self):
        rejected = self.run_script_process(
            "update_parallel_analysis_progress.py", "coreference-preparing",
        )
        self.assertNotEqual(0, rejected.returncode)
        progress = json.loads((self.cache / "阅读进度.json").read_text(encoding="utf-8"))
        self.assertEqual([], progress["candidateCompletedEpisodes"])
        self.assertFalse((self.cache / ".parallel-analysis-progress.lock").exists())

    def test_stale_receipt_is_rejected_after_case_package_changes(self):
        for episode, analysis in {
            1: candidate("旅人", 1, category="extras"),
            18: candidate("疤脸男人", 18),
            19: candidate("韩烈", 19, aliases=("疤脸男人",)),
        }.items():
            self.run_script("write_episode_candidates.py", str(episode), payload=analysis)
        prepared = self.run_script("prepare_asset_coreference.py")
        case_id = prepared["cases"][0]["caseId"]
        case = json.loads((self.cache / "身份案件" / f"{case_id}.json").read_text(encoding="utf-8"))
        ids = [item["candidateId"] for item in case["candidates"]]
        self.run_script("write_coreference_decision.py", case_id, payload=decision_for(
            case, ids, canonical_id=ids[-1], canonical_name="韩烈",
        ))
        receipt_path = self.cache / "身份回执" / f"{case_id}.json"
        stale = json.loads(receipt_path.read_text(encoding="utf-8"))
        stale["caseSha256"] = "0" * 64
        receipt_path.write_text(json.dumps(stale, ensure_ascii=False), encoding="utf-8")

        rejected = self.run_script_process("finalize_asset_coreference.py")

        self.assertNotEqual(0, rejected.returncode)
        self.assertFalse((self.cache / "累计记录" / "角色记录.json").exists())
        progress = json.loads((self.cache / "阅读进度.json").read_text(encoding="utf-8"))
        self.assertNotEqual("complete", progress["status"])

    def test_candidate_checkpoint_is_not_reused_after_raw_snapshot_changes(self):
        self.run_script("write_episode_candidates.py", "1", payload=candidate("旅人", 1))
        raw_path = self.cache / "单集原文" / "第001集.json"
        raw = json.loads(raw_path.read_text(encoding="utf-8"))
        raw["paragraphs"][0] = "右脸有刀疤的旅人改口询问渡口。"
        raw["blocks"][0]["text"] = raw["paragraphs"][0]
        raw_path.write_text(json.dumps(raw, ensure_ascii=False), encoding="utf-8")
        progress_path = self.cache / "阅读进度.json"
        progress = json.loads(progress_path.read_text(encoding="utf-8"))
        for item in progress["episodeManifest"]:
            if item["episode"] == 1:
                item["sha256"] = canonical_sha256(raw)
        progress_path.write_text(json.dumps(progress, ensure_ascii=False), encoding="utf-8")

        inspected = self.run_script("inspect_episode_candidates.py")

        self.assertEqual([], inspected["completedEpisodes"])


if __name__ == "__main__":
    unittest.main()
