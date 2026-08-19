const SUPPORTED_CONTRACTS = new Set(['full_v2', 'delta_v1', 'delta_v2']);

export const selectObservationSkillResources = ({
  observationContract,
  episodeAssetSkillPath,
  observationReferencePath
}) => {
  if (!SUPPORTED_CONTRACTS.has(observationContract)) {
    throw new TypeError(`Unsupported Observation contract: ${observationContract}`);
  }
  if (typeof episodeAssetSkillPath !== 'string' || episodeAssetSkillPath.length === 0
    || typeof observationReferencePath !== 'string' || observationReferencePath.length === 0) {
    throw new TypeError('Observation Skill resource paths must be nonempty strings');
  }
  if (observationContract === 'delta_v2') {
    return {
      mode: 'observation_reference_only',
      resources: [{ name: 'references/observation-mode.md', path: observationReferencePath }]
    };
  }
  return {
    mode: 'skill_and_observation_reference',
    resources: [
      { name: 'SKILL.md', path: episodeAssetSkillPath },
      { name: 'references/observation-mode.md', path: observationReferencePath }
    ]
  };
};
