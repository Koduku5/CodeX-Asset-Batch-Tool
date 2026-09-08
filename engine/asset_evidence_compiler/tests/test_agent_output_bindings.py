import unittest
from copy import deepcopy
from jsonschema import Draft202012Validator
from engine.asset_evidence_compiler.stage_repository import stage_input_descriptors
from engine.asset_evidence_compiler.narrative_importance import receipt_schema


class AgentOutputBindingTest(unittest.TestCase):
    def test_descriptor_supplies_only_dispatch_owned_bindings(self):
        for stage, business, expected in [
            ("observation", {"packet_id": "packet-1"}, {"p": "packet-1"}),
            ("identity", {"decisionId": "decision-1"}, {"decisionId": "decision-1"}),
            ("series", {"entityId": "entity-1"}, {"entityId": "entity-1"}),
        ]:
            item = {"itemId": "item-1", "inputSha256": "a" * 64, "status": "PENDING",
                    "payload": {"stage": stage, "businessPayload": business,
                                "prompt": "semantic task", "outputSchema": {}, "sdkOutputSchema": {}}}
            descriptor = stage_input_descriptors([item])[0]
            self.assertEqual(descriptor["outputBindings"], expected)

    def test_importance_references_are_restricted_to_provided_evidence_and_forms(self):
        schema = receipt_schema({
            "forms": [{"formId": "form-1"}], "evidence": [{"evidenceId": "block-1"}],
            "directEvents": [{"eventId": "event-1"}], "events": [{"eventId": "event-2"}],
            "sceneDirectory": [{"sceneId": "scene-1"}],
        })
        validate = Draft202012Validator(schema).is_valid
        answer = {"assessments": [{"formId": "form-1", "status": "assessed", "level": "core",
                  "reason": "揭露身份", "tags": ["身份／关系揭示"], "focus": "", "evidenceIds": ["block-1"]}],
                  "links": [], "requestedSceneIds": []}
        self.assertTrue(validate(answer))
        for field, value in [("formId", "wrong-form"), ("evidenceIds", ["invented-block"])]:
            invalid = deepcopy(answer)
            invalid["assessments"][0][field] = value
            self.assertFalse(validate(invalid))
        invalid = deepcopy(answer)
        invalid["requestedSceneIds"] = ["other-scene"]
        self.assertFalse(validate(invalid))


if __name__ == "__main__":
    unittest.main()
