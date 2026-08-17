import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SOFTWARE_SKILL_IDS = Object.freeze([
  'ka-episode-asset-analysis',
  'ka-cross-episode-identity-recall',
  'ka-asset-identity-visual-resolution',
  'ka-world-overview-synthesis',
  'ka-asset-visual-specs',
  'ka-builtin-imagegen'
]);

const softwareSkillIdSet = new Set(SOFTWARE_SKILL_IDS);

export const DEFAULT_SOFTWARE_SKILLS_ROOT = resolve(
  fileURLToPath(new URL('../../skills/', import.meta.url))
);

export const resolveNativeSoftwareSkillsRoot = (skillsRoot) => {
  if (typeof skillsRoot !== 'string' || !isAbsolute(skillsRoot)) {
    throw new TypeError('skillsRoot must be an absolute path');
  }
  return resolve(skillsRoot, '.agents', 'skills');
};

export const resolveSoftwareSkillPath = (skillsRoot, skillId) => {
  if (!softwareSkillIdSet.has(skillId)) {
    throw new TypeError(`Unknown software Skill: ${String(skillId)}`);
  }
  return resolve(resolveNativeSoftwareSkillsRoot(skillsRoot), skillId, 'SKILL.md');
};

export const DEFAULT_SOFTWARE_SKILLS_REGISTRY_PATH = resolve(
  DEFAULT_SOFTWARE_SKILLS_ROOT,
  'registry.json'
);

export const DEFAULT_EPISODE_ASSET_SKILL_PATH = resolveSoftwareSkillPath(
  DEFAULT_SOFTWARE_SKILLS_ROOT,
  'ka-episode-asset-analysis'
);

export const DEFAULT_CROSS_EPISODE_IDENTITY_SKILL_PATH = resolveSoftwareSkillPath(
  DEFAULT_SOFTWARE_SKILLS_ROOT,
  'ka-cross-episode-identity-recall'
);

export const DEFAULT_IDENTITY_VISUAL_RESOLUTION_SKILL_PATH = resolveSoftwareSkillPath(
  DEFAULT_SOFTWARE_SKILLS_ROOT,
  'ka-asset-identity-visual-resolution'
);

export const DEFAULT_WORLD_OVERVIEW_SKILL_PATH = resolveSoftwareSkillPath(
  DEFAULT_SOFTWARE_SKILLS_ROOT,
  'ka-world-overview-synthesis'
);

export const DEFAULT_ASSET_VISUAL_SPEC_SKILL_PATH = resolveSoftwareSkillPath(
  DEFAULT_SOFTWARE_SKILLS_ROOT,
  'ka-asset-visual-specs'
);

export const DEFAULT_BUILTIN_IMAGEGEN_SKILL_PATH = resolveSoftwareSkillPath(
  DEFAULT_SOFTWARE_SKILLS_ROOT,
  'ka-builtin-imagegen'
);
