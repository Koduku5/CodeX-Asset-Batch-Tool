import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';

import {
  DEFAULT_ASSET_VISUAL_SPEC_SKILL_PATH,
  DEFAULT_CROSS_EPISODE_IDENTITY_SKILL_PATH,
  DEFAULT_EPISODE_ASSET_SKILL_PATH,
  DEFAULT_IDENTITY_VISUAL_RESOLUTION_SKILL_PATH,
  DEFAULT_SOFTWARE_SKILLS_REGISTRY_PATH,
  DEFAULT_WORLD_OVERVIEW_SKILL_PATH
} from '../software-skill-layout.mjs';
import { isOutside } from './path-safety.mjs';
import { workerError } from './worker-errors.mjs';

const MAX_REGISTRY_BYTES = 64 * 1024;
const MAX_SKILL_BYTES = 1024 * 1024;
const MAX_SKILL_RESOURCE_BYTES = 256 * 1024;
const MAX_SKILL_METADATA_BYTES = 64 * 1024;
const SHA256 = /^[a-f0-9]{64}$/u;

export const EPISODE_ASSET_REFERENCE_FILES = Object.freeze([
  'characters-extras.md', 'creatures.md', 'scenes.md', 'props.md', 'observation-mode.md'
]);
export const CROSS_EPISODE_IDENTITY_REFERENCE_FILES = Object.freeze([
  'characters-extras.md', 'creatures.md', 'props.md', 'alias-claims.md'
]);
export const IDENTITY_VISUAL_RESOLUTION_REFERENCE_FILES = Object.freeze([
  'characters-extras.md', 'creatures.md', 'scenes.md', 'props.md'
]);
export const ASSET_VISUAL_SPEC_REFERENCE_FILES = Object.freeze([
  'characters.md', 'creatures.md', 'extras-npcs.md', 'scenes.md', 'props.md'
]);
const BUNDLE_SPECS = Object.freeze([
  Object.freeze({
    id: 'ka-episode-asset-analysis', references: EPISODE_ASSET_REFERENCE_FILES
  }),
  Object.freeze({
    id: 'ka-cross-episode-identity-recall', references: CROSS_EPISODE_IDENTITY_REFERENCE_FILES
  }),
  Object.freeze({
    id: 'ka-asset-identity-visual-resolution',
    references: IDENTITY_VISUAL_RESOLUTION_REFERENCE_FILES
  }),
  Object.freeze({
    id: 'ka-world-overview-synthesis', references: Object.freeze([])
  }),
  Object.freeze({
    id: 'ka-asset-visual-specs', references: ASSET_VISUAL_SPEC_REFERENCE_FILES
  }),
  Object.freeze({
    id: 'ka-builtin-imagegen',
    references: Object.freeze(['asset-type-rules.md', 'builtin-prompt-field-contract.md'])
  })
]);
const V3_BUNDLE_SPECS = Object.freeze([
  Object.freeze({ id: 'ka-episode-asset-analysis', references: EPISODE_ASSET_REFERENCE_FILES }),
  Object.freeze({ id: 'ka-world-overview-synthesis', references: Object.freeze([]) })
]);

export const SOFTWARE_SKILLS_REGISTRY_PATH = DEFAULT_SOFTWARE_SKILLS_REGISTRY_PATH;
export const SOFTWARE_EPISODE_ASSET_SKILL_PATH = DEFAULT_EPISODE_ASSET_SKILL_PATH;
export const SOFTWARE_CROSS_EPISODE_IDENTITY_SKILL_PATH =
  DEFAULT_CROSS_EPISODE_IDENTITY_SKILL_PATH;
export const SOFTWARE_IDENTITY_VISUAL_RESOLUTION_SKILL_PATH =
  DEFAULT_IDENTITY_VISUAL_RESOLUTION_SKILL_PATH;
export const SOFTWARE_WORLD_OVERVIEW_SKILL_PATH = DEFAULT_WORLD_OVERVIEW_SKILL_PATH;
export const SOFTWARE_ASSET_VISUAL_SPEC_SKILL_PATH = DEFAULT_ASSET_VISUAL_SPEC_SKILL_PATH;

const sameFileSnapshot = (left, right) => left.dev === right.dev
  && left.ino === right.ino
  && left.size === right.size
  && left.mtimeMs === right.mtimeMs;

const inspectDirectory = async (path, parent, label) => {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error(`unsafe ${label} directory`);
  }
  const canonical = await realpath(path);
  if (parent && isOutside(parent, canonical)) {
    throw new Error(`${label} directory escapes its owner`);
  }
  return Object.freeze({ path: canonical, info });
};

const inspectFile = async (path, owner, maxBytes, label) => {
  const before = await lstat(path);
  if (!before.isFile() || before.isSymbolicLink()
    || before.size <= 0 || before.size > maxBytes) {
    throw new Error(`unsafe ${label} file`);
  }
  const canonical = await realpath(path);
  if (isOutside(owner, canonical)) throw new Error(`${label} file escapes its owner`);
  const bytes = await readFile(canonical);
  const after = await lstat(canonical);
  if (!after.isFile() || after.isSymbolicLink()
    || !sameFileSnapshot(before, after) || bytes.length !== after.size) {
    throw new Error(`${label} file changed while being inspected`);
  }
  return Object.freeze({ path: canonical, info: after, bytes });
};

const inspectBundle = async (nativeSkillsRoot, spec) => {
  const configuredRoot = join(nativeSkillsRoot, spec.id);
  const root = await inspectDirectory(configuredRoot, nativeSkillsRoot, spec.id);
  const skill = await inspectFile(
    join(configuredRoot, 'SKILL.md'), root.path, MAX_SKILL_BYTES, `${spec.id} Skill`
  );
  const metadataRoot = await inspectDirectory(
    join(configuredRoot, 'agents'), root.path, `${spec.id} metadata`
  );
  const metadata = await inspectFile(
    join(configuredRoot, 'agents', 'openai.yaml'),
    metadataRoot.path,
    MAX_SKILL_METADATA_BYTES,
    `${spec.id} metadata`
  );
  const referencesRoot = spec.references.length
    ? await inspectDirectory(join(configuredRoot, 'references'), root.path, `${spec.id} references`)
    : null;
  const references = [];
  for (const filename of spec.references) {
    references.push(await inspectFile(
      join(configuredRoot, 'references', filename),
      referencesRoot.path,
      MAX_SKILL_RESOURCE_BYTES,
      `${spec.id} reference ${filename}`
    ));
  }
  return Object.freeze({
    id: spec.id, root, skill, metadataRoot, metadata, referencesRoot, references
  });
};

const relativeBundleEntry = (bundleId, suffix) =>
  `.agents/skills/${bundleId}/${suffix.replaceAll('\\', '/')}`;

const appendFingerprintEntry = (hash, relativePath, bytes) => {
  hash.update(relativePath).update('\0').update(bytes).update('\0');
};

const canonicalSkillHash = (bytes) => createHash('sha256')
  .update(Buffer.from(bytes.toString('utf8').replace(/\r\n/gu, '\n'), 'utf8'))
  .digest('hex');

export const inspectSoftwareSkills = async (registryPathInput) => {
  if (typeof registryPathInput !== 'string' || !isAbsolute(registryPathInput)) {
    throw workerError('SKILL_UNAVAILABLE', '软件级 Skill 注册表路径无效');
  }
  const configuredPath = resolve(registryPathInput);
  const configuredSkillsRoot = resolve(configuredPath, '..');
  if (basename(configuredPath).toLowerCase() !== 'registry.json'
    || basename(configuredSkillsRoot).toLowerCase() !== 'skills') {
    throw workerError('SKILL_UNAVAILABLE', '软件级 Skill 注册表路径无效');
  }
  try {
    const skillsRoot = await inspectDirectory(configuredSkillsRoot, null, 'software Skills');
    const registry = await inspectFile(
      configuredPath, skillsRoot.path, MAX_REGISTRY_BYTES, 'software Skill registry'
    );
    const agentsRoot = await inspectDirectory(
      join(configuredSkillsRoot, '.agents'), skillsRoot.path, '.agents'
    );
    const nativeSkillsRoot = await inspectDirectory(
      join(configuredSkillsRoot, '.agents', 'skills'), agentsRoot.path, 'native Skills'
    );
    const registryValue = JSON.parse(registry.bytes.toString('utf8'));
    const expectedIds = BUNDLE_SPECS.map(({ id }) => id).sort();
    const actualIds = registryValue && typeof registryValue === 'object'
      && !Array.isArray(registryValue) && registryValue.version === 1
      && registryValue.skills && typeof registryValue.skills === 'object'
      && !Array.isArray(registryValue.skills)
      ? Object.keys(registryValue.skills).sort()
      : [];
    if (actualIds.length !== expectedIds.length
      || actualIds.some((id, index) => id !== expectedIds[index])) {
      throw new Error('software Skill registry contains an unexpected Skill set');
    }
    const bundles = new Map();
    for (const spec of BUNDLE_SPECS) {
      const bundle = await inspectBundle(nativeSkillsRoot.path, spec);
      const record = registryValue.skills[spec.id];
      if (!record || typeof record !== 'object' || Array.isArray(record)
        || !Number.isSafeInteger(record.revision) || record.revision < 1
        || record.entry !== relativeBundleEntry(spec.id, 'SKILL.md')
        || typeof record.sha256 !== 'string' || !SHA256.test(record.sha256)
        || canonicalSkillHash(bundle.skill.bytes) !== record.sha256) {
        throw new Error(`invalid registry record for ${spec.id}`);
      }
      bundles.set(spec.id, bundle);
    }

    const hash = createHash('sha256');
    appendFingerprintEntry(hash, 'registry.json', registry.bytes);
    const identityParts = [
      skillsRoot.info, registry.info, agentsRoot.info, nativeSkillsRoot.info
    ].map((info) => `${info.dev}:${info.ino}`);
    for (const spec of BUNDLE_SPECS) {
      const bundle = bundles.get(spec.id);
      appendFingerprintEntry(hash, relativeBundleEntry(spec.id, 'SKILL.md'), bundle.skill.bytes);
      appendFingerprintEntry(
        hash, relativeBundleEntry(spec.id, 'agents/openai.yaml'), bundle.metadata.bytes
      );
      identityParts.push(
        `${bundle.root.info.dev}:${bundle.root.info.ino}`,
        `${bundle.skill.info.dev}:${bundle.skill.info.ino}`,
        `${bundle.metadataRoot.info.dev}:${bundle.metadataRoot.info.ino}`,
        `${bundle.metadata.info.dev}:${bundle.metadata.info.ino}`
      );
      if (bundle.referencesRoot) {
        identityParts.push(`${bundle.referencesRoot.info.dev}:${bundle.referencesRoot.info.ino}`);
      }
      for (const [index, reference] of bundle.references.entries()) {
        appendFingerprintEntry(
          hash,
          relativeBundleEntry(spec.id, `references/${spec.references[index]}`),
          reference.bytes
        );
        identityParts.push(`${reference.info.dev}:${reference.info.ino}`);
      }
    }
    const episode = bundles.get('ka-episode-asset-analysis');
    const crossEpisodeIdentity = bundles.get('ka-cross-episode-identity-recall');
    const identityVisualResolution = bundles.get('ka-asset-identity-visual-resolution');
    const worldOverview = bundles.get('ka-world-overview-synthesis');
    const visualSpec = bundles.get('ka-asset-visual-specs');
    return Object.freeze({
      id: 'ka-software-skills',
      configuredPath,
      registryPath: registry.path,
      skillsRoot: skillsRoot.path,
      episodeAssetSkillPath: episode.skill.path,
      episodeAssetReferencePaths: Object.freeze(
        episode.references.map((reference) => reference.path)
      ),
      crossEpisodeIdentitySkillPath: crossEpisodeIdentity.skill.path,
      crossEpisodeIdentityReferencePaths: Object.freeze({
        charactersExtras: crossEpisodeIdentity.references[0].path,
        creatures: crossEpisodeIdentity.references[1].path,
        props: crossEpisodeIdentity.references[2].path,
        aliasClaims: crossEpisodeIdentity.references[3].path
      }),
      identityVisualResolutionSkillPath: identityVisualResolution.skill.path,
      identityVisualResolutionReferencePaths: Object.freeze({
        characters: identityVisualResolution.references[0].path,
        extras: identityVisualResolution.references[0].path,
        creatures: identityVisualResolution.references[1].path,
        scenes: identityVisualResolution.references[2].path,
        props: identityVisualResolution.references[3].path
      }),
      worldOverviewSkillPath: worldOverview.skill.path,
      assetVisualSpecSkillPath: visualSpec.skill.path,
      assetVisualSpecReferencePaths: Object.freeze(Object.fromEntries(
        ASSET_VISUAL_SPEC_REFERENCE_FILES.map((filename, index) => [
          filename === 'extras-npcs.md' ? 'extras' : filename.slice(0, -3),
          visualSpec.references[index].path
        ])
      )),
      fileIdentity: identityParts.join('|'),
      sha256: hash.digest('hex')
    });
  } catch (error) {
    if (error?.code === 'SKILL_UNAVAILABLE') throw error;
    throw workerError('SKILL_UNAVAILABLE', '软件级 Skill 注册表或原生 Skill 不可用', error);
  }
};

// V3 deliberately has no authority over the removed cross-episode and visual
// Skills.  Its identity/visual contracts are versioned code, while this
// snapshot binds only the two user-approved source-of-truth Skills.
export const inspectV3SoftwareSkills = async (registryPathInput) => {
  if (typeof registryPathInput !== 'string' || !isAbsolute(registryPathInput)) {
    throw workerError('SKILL_UNAVAILABLE', '软件级 Skill 注册表路径无效');
  }
  const configuredPath = resolve(registryPathInput);
  const configuredSkillsRoot = resolve(configuredPath, '..');
  try {
    const skillsRoot = await inspectDirectory(configuredSkillsRoot, null, 'software Skills');
    const registry = await inspectFile(configuredPath, skillsRoot.path, MAX_REGISTRY_BYTES, 'software Skill registry');
    const agentsRoot = await inspectDirectory(join(configuredSkillsRoot, '.agents'), skillsRoot.path, '.agents');
    const nativeSkillsRoot = await inspectDirectory(join(configuredSkillsRoot, '.agents', 'skills'), agentsRoot.path, 'native Skills');
    const registryValue = JSON.parse(registry.bytes.toString('utf8'));
    if (!registryValue || typeof registryValue !== 'object' || Array.isArray(registryValue)
      || registryValue.version !== 1 || !registryValue.skills || typeof registryValue.skills !== 'object') {
      throw new Error('invalid software Skill registry');
    }
    const bundles = new Map();
    const hash = createHash('sha256');
    const identityParts = [skillsRoot.info, registry.info, agentsRoot.info, nativeSkillsRoot.info]
      .map((info) => `${info.dev}:${info.ino}`);
    for (const spec of V3_BUNDLE_SPECS) {
      const bundle = await inspectBundle(nativeSkillsRoot.path, spec);
      const record = registryValue.skills[spec.id];
      if (!record || typeof record !== 'object' || Array.isArray(record)
        || !Number.isSafeInteger(record.revision) || record.revision < 1
        || record.entry !== relativeBundleEntry(spec.id, 'SKILL.md')
        || typeof record.sha256 !== 'string' || !SHA256.test(record.sha256)
        || canonicalSkillHash(bundle.skill.bytes) !== record.sha256) {
        throw new Error(`invalid V3 Skill registry record for ${spec.id}`);
      }
      bundles.set(spec.id, bundle);
      appendFingerprintEntry(hash, relativeBundleEntry(spec.id, 'SKILL.md'), bundle.skill.bytes);
      appendFingerprintEntry(hash, relativeBundleEntry(spec.id, 'agents/openai.yaml'), bundle.metadata.bytes);
      identityParts.push(`${bundle.root.info.dev}:${bundle.root.info.ino}`, `${bundle.skill.info.dev}:${bundle.skill.info.ino}`);
      for (const [index, reference] of bundle.references.entries()) {
        appendFingerprintEntry(hash, relativeBundleEntry(spec.id, `references/${spec.references[index]}`), reference.bytes);
        identityParts.push(`${reference.info.dev}:${reference.info.ino}`);
      }
    }
    const episode = bundles.get('ka-episode-asset-analysis');
    const worldOverview = bundles.get('ka-world-overview-synthesis');
    return Object.freeze({
      id: 'ka-software-skills-v3', configuredPath, skillsRoot: skillsRoot.path,
      episodeAssetSkillPath: episode.skill.path,
      episodeAssetReferencePaths: Object.freeze(episode.references.map((reference) => reference.path)),
      worldOverviewSkillPath: worldOverview.skill.path,
      fileIdentity: identityParts.join('|'), sha256: hash.digest('hex')
    });
  } catch (error) {
    if (error?.code === 'SKILL_UNAVAILABLE') throw error;
    throw workerError('SKILL_UNAVAILABLE', 'V3 所需软件级 Skill 不可用', error);
  }
};

export const verifySoftwareSkills = async (snapshot) => {
  const current = await inspectSoftwareSkills(snapshot.configuredPath);
  if (current.fileIdentity !== snapshot.fileIdentity || current.sha256 !== snapshot.sha256) {
    throw workerError('SKILL_CHANGED', '软件级 Skill 在任务期间发生变化');
  }
};

export const verifyV3SoftwareSkills = async (snapshot) => {
  const current = await inspectV3SoftwareSkills(snapshot.configuredPath);
  if (current.fileIdentity !== snapshot.fileIdentity || current.sha256 !== snapshot.sha256) {
    throw workerError('SKILL_CHANGED', 'V3 所需软件级 Skill 在任务期间发生变化');
  }
};

export const publicSkillsReceipt = (snapshot) => Object.freeze({
  id: snapshot.id,
  sha256: snapshot.sha256
});
