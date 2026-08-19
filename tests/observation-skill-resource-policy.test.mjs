import assert from 'node:assert/strict';
import test from 'node:test';

import { selectObservationSkillResources } from '../src/server/codex-agent/observation-skill-resource-policy.mjs';

const paths = {
  episodeAssetSkillPath: 'C:/skills/episode/SKILL.md',
  observationReferencePath: 'C:/skills/episode/references/observation-mode.md'
};

test('compact delta v2 sends only the observation rule reference', () => {
  assert.deepEqual(selectObservationSkillResources({ observationContract: 'delta_v2', ...paths }), {
    mode: 'observation_reference_only',
    resources: [{
      name: 'references/observation-mode.md',
      path: paths.observationReferencePath
    }]
  });
});

test('legacy observation contracts keep the complete Skill router', () => {
  for (const observationContract of ['full_v2', 'delta_v1']) {
    assert.deepEqual(selectObservationSkillResources({ observationContract, ...paths }), {
      mode: 'skill_and_observation_reference',
      resources: [
        { name: 'SKILL.md', path: paths.episodeAssetSkillPath },
        { name: 'references/observation-mode.md', path: paths.observationReferencePath }
      ]
    });
  }
});

test('unknown contracts fail closed', () => {
  assert.throws(
    () => selectObservationSkillResources({ observationContract: 'delta_v3', ...paths }),
    /Unsupported Observation contract/u
  );
});
