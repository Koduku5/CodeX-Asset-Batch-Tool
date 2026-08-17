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


def candidate(name, episode, *, category="characters", aliases=(), setting=None):
    block_id = f"EP{episode:04d}-B00001"
    record = {
        "nameClaims": [
            {"text": name, "role": "primary", "evidenceBlockIds": [block_id]},
            *(
                {"text": alias, "role": "alias", "evidenceBlockIds": [block_id]}
                for alias in aliases
            ),
        ],
        "visualEvidenceMode": "explicit",
        "scriptSetting": setting or f"第{episode}集出现{name}，右脸留有刀疤。",
        "evidenceBlockIds": [block_id],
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


def empty_candidate_analysis(episode):
    return {
        "source": "长剧.txt", "episode": episode, "scriptAnalysis": [],
        "candidates": {key: [] for key in CATEGORIES}, "exclusions": [],
    }


def decision_for(case, ids, *, canonical_id=None, forms=None):
    by_id = {item["candidateId"]: item for item in case["candidates"]}
    canonical_id = canonical_id or ids[0]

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
            "supportingEvidenceIds": evidence(ids),
            "visualForms": [{
                "candidateIds": form_ids,
                "canonicalCandidateId": form_ids[0],
                "supportingEvidenceIds": evidence(form_ids),
            } for form_ids in (forms or [ids])],
        }],
        "uncertainIdentityCandidates": [],
    }


def uncertain_decision_for(case):
    return {
        "caseId": case["caseId"],
        "entities": [],
        "uncertainIdentityCandidates": [{
            "candidateId": item["candidateId"],
            "supportingEvidenceIds": [item["evidence"][0]["blockId"]],
        } for item in case["candidates"]],
    }


class CoreferencePipelineIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        shutil.copytree(ENGINE_ASSETS, self.root / "assets")
        (self.root / "剧本").mkdir()
        (self.root / "剧本" / "长剧.txt").write_text("长距离身份测试\n", encoding="utf-8")
        self.cache = self.root / "cache"
        self.coreference = self.cache / "身份消解"
        self.scout_inputs = self.coreference / "召回" / "输入"
        self.resolver_inputs = self.coreference / "案件" / "输入"
        self.resolver_receipts = self.coreference / "案件" / "回执"
        self.residual_resolver_inputs = self.coreference / "残余复查" / "案件" / "输入"
        self.residual_resolver_receipts = self.coreference / "残余复查" / "案件" / "回执"
        self.residual_resolver_manifest = self.coreference / "残余复查" / "案件" / "清单.json"
        self.ledgers = self.coreference / "账本"
        for directory in ("单集原文", "单集分析", "累计记录"):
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
            [sys.executable, str(ENGINE_SCRIPTS / "pipeline" / name), str(self.root), *arguments],
            input=None if payload is None else json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            capture_output=True, timeout=20, check=False,
        )
        return process

    def run_script(self, name, *arguments, payload=None):
        process = self.run_script_process(name, *arguments, payload=payload)
        stderr = process.stderr.decode("utf-8", errors="replace")
        self.assertEqual(0, process.returncode, stderr)
        return json.loads(process.stdout.decode("utf-8"))

    def complete_residual_round(self, decision_selector=None):
        """Prepare the only residual pass and complete every generated RCASE."""
        prepared = self.run_script("prepare_residual_cases.py")
        for descriptor in prepared["cases"]:
            case = json.loads(
                (self.residual_resolver_inputs / descriptor["filename"]).read_text(
                    encoding="utf-8",
                )
            )
            self.assertIsNotNone(
                decision_selector,
                f"测试产生了未预期的残余案件 {case['caseId']}",
            )
            decision = decision_selector(case)
            self.run_script(
                "write_residual_coreference_decision.py",
                case["caseId"],
                payload=decision,
            )
        return prepared

    def replace_raw_texts(self, replacements):
        progress_path = self.cache / "阅读进度.json"
        progress = json.loads(progress_path.read_text(encoding="utf-8"))
        manifest_by_episode = {
            item["episode"]: item for item in progress["episodeManifest"]
        }
        for episode, text in replacements.items():
            raw_path = self.cache / "单集原文" / f"第{episode:03d}集.json"
            raw = json.loads(raw_path.read_text(encoding="utf-8"))
            raw["paragraphs"] = [text]
            raw["blocks"][0]["text"] = text
            raw_path.write_text(json.dumps(raw, ensure_ascii=False), encoding="utf-8")
            manifest_by_episode[episode]["sha256"] = canonical_sha256(raw)
        progress_path.write_text(json.dumps(progress, ensure_ascii=False), encoding="utf-8")

    def test_long_distance_case_decision_and_atomic_formal_publication(self):
        supplied = {
            1: candidate("旅人", 1, category="extras"),
            18: candidate("疤脸男人", 18),
            19: candidate("韩烈", 19, aliases=("疤脸男人", "旅人")),
        }
        for episode, analysis in supplied.items():
            self.run_script("write_episode_candidates.py", str(episode), payload=analysis)
        inspected = self.run_script("inspect_episode_candidates.py")
        self.assertEqual([1, 18, 19], inspected["completedEpisodes"])
        prepared = self.run_script("prepare_asset_coreference.py")
        self.assertEqual(1, len(prepared["cases"]))
        case_id = prepared["cases"][0]["caseId"]
        self.assertRegex(prepared["cases"][0]["caseSha256"], r"^[0-9a-f]{64}$")
        case = json.loads((self.resolver_inputs / f"{case_id}.json").read_text(encoding="utf-8"))
        ids = [item["candidateId"] for item in case["candidates"]]
        self.run_script("write_coreference_decision.py", case_id, payload=decision_for(
            case, ids, canonical_id=ids[-1],
        ))
        resumed = self.run_script("prepare_asset_coreference.py")
        self.assertEqual([case_id], resumed["completedCaseIds"])
        residual = self.complete_residual_round()
        self.assertEqual([], residual["cases"])
        receipt = self.run_script("finalize_asset_coreference.py")
        self.assertEqual(1, receipt["formalAssetCount"])
        characters = json.loads(
            (self.cache / "累计记录" / "角色记录.json").read_text(encoding="utf-8")
        )
        self.assertEqual("CHAR-001-EP1", characters[0]["assetId"])
        self.assertEqual("ENTITY-000001", characters[0]["entityId"])
        self.assertEqual("韩烈", characters[0]["assetName"])
        self.assertFalse((self.cache / "角色出场统计.json").exists())
        self.assertFalse((self.ledgers / "角色出场.json").exists())
        progress = json.loads((self.cache / "阅读进度.json").read_text(encoding="utf-8"))
        self.assertEqual("complete", progress["status"])
        self.assertEqual([1, 18, 19], progress["completedEpisodes"])

    def test_uncertain_subjects_remain_pending_without_formal_assets(self):
        supplied = {
            1: candidate("旅人", 1, category="extras"),
            18: candidate("疤脸男人", 18),
            19: candidate("韩烈", 19, aliases=("疤脸男人", "旅人")),
        }
        for episode, analysis in supplied.items():
            self.run_script("write_episode_candidates.py", str(episode), payload=analysis)
        prepared = self.run_script("prepare_asset_coreference.py")
        self.assertEqual(1, len(prepared["cases"]))
        case_id = prepared["cases"][0]["caseId"]
        case = json.loads(
            (self.resolver_inputs / f"{case_id}.json").read_text(encoding="utf-8")
        )
        self.run_script(
            "write_coreference_decision.py",
            case_id,
            payload=uncertain_decision_for(case),
        )

        residual = self.complete_residual_round()
        self.assertEqual([], residual["cases"])
        receipt = self.run_script("finalize_asset_coreference.py")

        self.assertEqual(0, receipt["formalAssetCount"])
        self.assertEqual(3, receipt["pendingCount"])
        progress = json.loads(
            (self.cache / "阅读进度.json").read_text(encoding="utf-8")
        )
        self.assertEqual("pending_review", progress["coreferenceStatus"])
        self.assertEqual("complete", progress["residualStatus"])
        self.assertFalse((self.cache / "角色出场统计.json").exists())
        self.assertFalse((self.ledgers / "角色出场.json").exists())
        pending = json.loads(
            (self.cache / "待确认记录.json").read_text(encoding="utf-8")
        )
        self.assertEqual(3, len(pending))

    def test_same_entity_new_visual_form_is_published_as_two_asset_ids(self):
        supplied = {
            1: candidate("旅人", 1),
            18: candidate("疤脸男人", 18),
            19: candidate("韩烈·战损形态", 19, aliases=("疤脸男人", "旅人")),
        }
        for episode, analysis in supplied.items():
            self.run_script("write_episode_candidates.py", str(episode), payload=analysis)
        prepared = self.run_script("prepare_asset_coreference.py")
        self.assertEqual(1, len(prepared["cases"]))
        case_id = prepared["cases"][0]["caseId"]
        case = json.loads((self.resolver_inputs / f"{case_id}.json").read_text(encoding="utf-8"))
        ids = [item["candidateId"] for item in case["candidates"]]
        self.run_script("write_coreference_decision.py", case_id, payload=decision_for(
            case,
            ids,
            canonical_id=ids[-1],
            forms=[ids[:2], [ids[-1]]],
        ))

        residual = self.complete_residual_round()
        self.assertEqual([], residual["cases"])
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

    def test_semantic_scout_receipt_augments_recall_before_resolver(self):
        for episode, analysis in {
            1: candidate("黄铜钥匙", 1, category="props"),
            18: candidate("十三号钥匙", 18, category="props"),
            19: candidate("仓库备用钥匙", 19, category="props"),
        }.items():
            self.run_script("write_episode_candidates.py", str(episode), payload=analysis)

        bridge_state = self.run_script("prepare_semantic_bridge.py")

        self.assertEqual(1, len(bridge_state["packages"]))
        descriptor = bridge_state["packages"][0]
        package = json.loads(
            (self.scout_inputs / descriptor["filename"]).read_text(encoding="utf-8")
        )
        component_by_episode = {
            component["candidates"][0]["episode"]: component["componentId"]
            for component in package["components"]
        }
        self.run_script(
            "write_semantic_bridge_decision.py",
            descriptor["bridgeId"],
            payload={
                "bridgeId": descriptor["bridgeId"],
                "bridgeGroups": [{"componentIds": [
                    component_by_episode[1], component_by_episode[18],
                ]}],
                "aliasClaims": [],
            },
        )

        prepared = self.run_script("prepare_asset_coreference.py")

        self.assertEqual(1, prepared["edgeCount"])
        self.assertEqual(1, len(prepared["cases"]))
        case = json.loads(
            (self.resolver_inputs / prepared["cases"][0]["filename"]).read_text(encoding="utf-8")
        )
        self.assertEqual(
            {"黄铜钥匙", "十三号钥匙"},
            {item["proposedName"] for item in case["candidates"]},
        )
        self.assertEqual(
            ["semantic_bridge"],
            [channel["channel"] for channel in case["retrievalEdges"][0]["channels"]],
        )

    def test_script_residual_targets_create_one_rcase_and_publish_only_after_resolver(self):
        self.replace_raw_texts({
            1: "桌上放着一把黄铜钥匙，钥匙柄刻着‘十三’。",
            18: "管理员从封袋中取出黄铜十三号钥匙。",
            19: "空仓库里没有出现需要制作的视觉资产。",
        })
        supplied = {
            1: candidate(
                "刻着‘十三’的黄铜钥匙",
                1,
                category="props",
                setting="黄铜钥匙柄上刻着‘十三’，表面有旧磨痕。",
            ),
            18: candidate(
                "黄铜十三号钥匙",
                18,
                category="props",
                setting="黄铜十三号钥匙装在透明封存袋内。",
            ),
            19: empty_candidate_analysis(19),
        }
        for episode, analysis in supplied.items():
            self.run_script("write_episode_candidates.py", str(episode), payload=analysis)

        scout = self.run_script("prepare_semantic_bridge.py")
        self.assertEqual(0, scout["exactEdgeCount"])
        self.assertEqual(1, len(scout["packages"]))
        for descriptor in scout["packages"]:
            self.run_script(
                "write_semantic_bridge_decision.py",
                descriptor["bridgeId"],
                payload={
                    "bridgeId": descriptor["bridgeId"],
                    "bridgeGroups": [],
                    "aliasClaims": [],
                },
            )

        first = self.run_script("prepare_asset_coreference.py")
        self.assertEqual(0, first["edgeCount"])
        self.assertEqual([], first["cases"])

        def residual_decision(case):
            ordered = sorted(case["candidates"], key=lambda item: item["episode"])
            ids = [item["candidateId"] for item in ordered]
            self.assertEqual([1, 18], [item["episode"] for item in ordered])
            return decision_for(
                case,
                ids,
                canonical_id=ids[-1],
                forms=[[candidate_id] for candidate_id in ids],
            )

        residual = self.complete_residual_round(residual_decision)
        self.assertEqual(1, len(residual["cases"]))
        self.assertEqual(1, residual["round"])
        residual_case = json.loads(
            (
                self.residual_resolver_inputs
                / residual["cases"][0]["filename"]
            ).read_text(encoding="utf-8")
        )
        self.assertTrue(residual_case["caseId"].startswith("RCASE-"))
        self.assertEqual({1, 18}, {
            item["episode"] for item in residual_case["candidates"]
        })
        self.assertTrue(any(
            channel["channel"] == "residual_target"
            for edge in residual_case["retrievalEdges"]
            for channel in edge["channels"]
        ))

        residual_manifest = json.loads(
            self.residual_resolver_manifest.read_text(encoding="utf-8")
        )
        self.assertEqual(residual["targetCount"], residual_manifest["targetCount"])
        self.assertGreaterEqual(residual_manifest["residualCandidateCount"], 1)
        self.assertEqual(1, len(residual_manifest["cases"]))
        self.assertFalse((self.coreference / "残余复查" / "目标").exists())
        resumed = self.run_script("prepare_residual_cases.py")
        self.assertEqual(
            [residual_case["caseId"]],
            resumed["completedCaseIds"],
        )
        self.assertFalse((self.cache / "累计记录" / "道具记录.json").exists())
        self.assertFalse((self.ledgers / "别名称呼.json").exists())

        receipt = self.run_script("finalize_asset_coreference.py")

        self.assertEqual(1, receipt["entityCount"])
        self.assertEqual(2, receipt["visualFormCount"])
        self.assertEqual(2, receipt["formalAssetCount"])
        self.assertEqual(1, receipt["residualCaseCount"])
        props = json.loads(
            (self.cache / "累计记录" / "道具记录.json").read_text(encoding="utf-8")
        )
        self.assertEqual(2, len(props))
        self.assertEqual(1, len({item["entityId"] for item in props}))
        self.assertEqual(2, len({item["assetId"] for item in props}))

    def test_semantic_alias_is_published_after_resolver_split_with_shared_label(self):
        replacements = {
            18: "沈砚右脸有刀疤，旁人称他为鸦先生。",
            19: "顾长川右脸有刀疤，在地下交易中也使用密名鸦先生。",
        }
        progress_path = self.cache / "阅读进度.json"
        progress = json.loads(progress_path.read_text(encoding="utf-8"))
        manifest_by_episode = {
            item["episode"]: item for item in progress["episodeManifest"]
        }
        for episode, text in replacements.items():
            raw_path = self.cache / "单集原文" / f"第{episode:03d}集.json"
            raw = json.loads(raw_path.read_text(encoding="utf-8"))
            raw["paragraphs"] = [text]
            raw["blocks"][0]["text"] = text
            raw_path.write_text(json.dumps(raw, ensure_ascii=False), encoding="utf-8")
            manifest_by_episode[episode]["sha256"] = canonical_sha256(raw)
        progress_path.write_text(json.dumps(progress, ensure_ascii=False), encoding="utf-8")
        for episode, analysis in {
            1: candidate("旅人", 1),
            18: candidate("沈砚", 18, aliases=("鸦先生",)),
            19: candidate("顾长川", 19),
        }.items():
            self.run_script("write_episode_candidates.py", str(episode), payload=analysis)

        bridge_state = self.run_script("prepare_semantic_bridge.py")
        descriptor = bridge_state["packages"][0]
        package = json.loads(
            (self.scout_inputs / descriptor["filename"]).read_text(encoding="utf-8")
        )
        candidates_by_episode = {
            component["candidates"][0]["episode"]: (
                component, component["candidates"][0]
            )
            for component in package["components"]
        }
        late_component, late_candidate = candidates_by_episode[19]
        self.run_script(
            "write_semantic_bridge_decision.py",
            descriptor["bridgeId"],
            payload={
                "bridgeId": descriptor["bridgeId"],
                "bridgeGroups": [{"componentIds": [
                    candidates_by_episode[18][0]["componentId"],
                    late_component["componentId"],
                ]}],
                "aliasClaims": [{
                    "targetCandidateId": late_candidate["candidateId"],
                    "alias": "鸦先生",
                    "claimType": "attested",
                    "context": "顾长川在地下交易中使用该密名",
                    "evidenceRefs": [late_candidate["identityEvidence"][0]["refId"]],
                }],
            },
        )
        prepared = self.run_script("prepare_asset_coreference.py")
        self.assertEqual(1, len(prepared["cases"]))
        case_id = prepared["cases"][0]["caseId"]
        case = json.loads(
            (self.resolver_inputs / f"{case_id}.json").read_text(encoding="utf-8")
        )
        entities = []
        for item in case["candidates"]:
            evidence_id = item["evidence"][0]["blockId"]
            entities.append({
                "candidateIds": [item["candidateId"]],
                "canonicalCandidateId": item["candidateId"],
                "supportingEvidenceIds": [evidence_id],
                "visualForms": [{
                    "candidateIds": [item["candidateId"]],
                    "canonicalCandidateId": item["candidateId"],
                    "supportingEvidenceIds": [evidence_id],
                }],
            })
        self.run_script("write_coreference_decision.py", case_id, payload={
            "caseId": case_id,
            "entities": entities,
            "uncertainIdentityCandidates": [],
        })

        residual = self.complete_residual_round()
        self.assertEqual([], residual["cases"])
        self.run_script("finalize_asset_coreference.py")

        characters = json.loads(
            (self.cache / "累计记录" / "角色记录.json").read_text(encoding="utf-8")
        )
        shen = next(item for item in characters if item["assetName"] == "沈砚")
        gu = next(item for item in characters if item["assetName"] == "顾长川")
        self.assertNotEqual(shen["entityId"], gu["entityId"])
        self.assertIn("鸦先生", shen["aliases"])
        self.assertIn("鸦先生", gu["aliases"])
        alias_ledger = json.loads(
            (self.ledgers / "别名称呼.json").read_text(encoding="utf-8")
        )
        owners = {
            item["entityId"] for item in alias_ledger["claims"]
            if item["alias"] == "鸦先生"
        }
        self.assertEqual({shen["entityId"], gu["entityId"]}, owners)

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
        premature_finalize = self.run_script_process(script, "finalizing")
        self.assertNotEqual(0, premature_finalize.returncode)
        self.run_script(script, "residual-preparing")
        self.run_script(script, "residual-resolving", "2", "1")
        self.run_script(script, "residual-case-complete", "2")
        self.run_script(script, "finalizing")

        progress = json.loads((self.cache / "阅读进度.json").read_text(encoding="utf-8"))
        self.assertEqual("finalizing", progress["analysisPhase"])
        self.assertEqual([], progress["activeEpisodes"])
        self.assertEqual(2, progress["coreferenceCompletedCaseCount"])
        self.assertEqual(2, progress["coreferenceCaseTotal"])
        self.assertEqual("finalizing", progress["coreferenceStatus"])
        self.assertEqual("ready", progress["residualStatus"])
        self.assertEqual(2, progress["residualCompletedCaseCount"])
        self.assertEqual(2, progress["residualCaseTotal"])

    def test_parallel_progress_allows_zero_residual_cases_to_finalize(self):
        script = "update_parallel_analysis_progress.py"
        self.run_script(
            script, "candidate-sync", payload={"completedEpisodes": [1, 18, 19]},
        )
        self.run_script(script, "coreference-preparing")
        self.run_script(script, "coreference-resolving", "0", "0")
        self.run_script(script, "residual-preparing")
        self.run_script(script, "residual-resolving", "0", "0")
        self.run_script(script, "finalizing")

        progress = json.loads((self.cache / "阅读进度.json").read_text(encoding="utf-8"))
        self.assertEqual("finalizing", progress["analysisPhase"])
        self.assertEqual("ready", progress["residualStatus"])
        self.assertEqual(0, progress["residualCompletedCaseCount"])
        self.assertEqual(0, progress["residualCaseTotal"])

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
        case = json.loads((self.resolver_inputs / f"{case_id}.json").read_text(encoding="utf-8"))
        ids = [item["candidateId"] for item in case["candidates"]]
        self.run_script("write_coreference_decision.py", case_id, payload=decision_for(
            case, ids, canonical_id=ids[-1],
        ))
        residual = self.complete_residual_round()
        self.assertEqual([], residual["cases"])
        receipt_path = self.resolver_receipts / f"{case_id}.json"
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
