import { createHash, randomUUID } from 'node:crypto';
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { writeJsonAtomic } from '../../engine/scripts/lib/pipeline_runtime.mjs';
import { inspectSoftwareSkills } from './codex-agent/software-skill-integrity.mjs';
import { isOutside } from './codex-agent/path-safety.mjs';
import { validateDisplayName, validateProjectId } from './software-workspace/contracts.mjs';
import { assertSafeTargetChain, lstatOrNull } from './software-workspace/path-safety.mjs';

const ORCHESTRATOR_SKILL_ID = 'ka-imagegen-orchestrator';
const ORCHESTRATOR_FILES = Object.freeze([
  'SKILL.md',
  'agents/openai.yaml',
  'references/ticket-contract.md',
  'references/supervisor.md',
  'references/worker.md',
  'references/gallery-worker.md',
  'scripts/invoke-managed-session.ps1',
  'scripts/invoke-worker.ps1',
  'scripts/managed-session-gateway.mjs',
  'scripts/ticket-contract.psm1',
  'scripts/validate-ticket.ps1'
]);

class BundleShapeError extends Error {}

const hashBundle = async (root) => {
  const [rootEntries, agentEntries, referenceEntries, scriptEntries] = await Promise.all([
    readdir(root),
    readdir(join(root, 'agents')),
    readdir(join(root, 'references')),
    readdir(join(root, 'scripts'))
  ]);
  if (rootEntries.sort().join('\0') !== ['SKILL.md', 'agents', 'references', 'scripts'].sort().join('\0')
    || agentEntries.sort().join('\0') !== 'openai.yaml'
    || referenceEntries.sort().join('\0') !== [
      'gallery-worker.md', 'supervisor.md', 'ticket-contract.md', 'worker.md'
    ].join('\0')
    || scriptEntries.sort().join('\0') !== [
      'invoke-managed-session.ps1', 'invoke-worker.ps1', 'managed-session-gateway.mjs',
      'ticket-contract.psm1', 'validate-ticket.ps1'
    ].join('\0')) {
    throw new BundleShapeError('ImageGen orchestrator bundle contains unexpected entries');
  }
  const hash = createHash('sha256');
  for (const relativePath of ORCHESTRATOR_FILES) {
    const file = join(root, ...relativePath.split('/'));
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error(`unsafe ImageGen orchestrator file: ${relativePath}`);
    }
    const bytes = await readFile(file);
    hash.update(relativePath).update('\0').update(bytes).update('\0');
  }
  return hash.digest('hex');
};

const copyBundle = async (sourceRoot, targetRoot) => {
  await Promise.all([
    mkdir(join(targetRoot, 'agents'), { recursive: true }),
    mkdir(join(targetRoot, 'references'), { recursive: true }),
    mkdir(join(targetRoot, 'scripts'), { recursive: true })
  ]);
  for (const relativePath of ORCHESTRATOR_FILES) {
    await copyFile(
      join(sourceRoot, ...relativePath.split('/')),
      join(targetRoot, ...relativePath.split('/'))
    );
  }
};

const replaceBundle = async ({ projectRoot, sourceRoot, targetRoot }) => {
  const parent = dirname(targetRoot);
  await assertSafeTargetChain(projectRoot, parent, 'Codex 项目调度 Skill 目录');
  await mkdir(parent, { recursive: true });
  await assertSafeTargetChain(projectRoot, parent, 'Codex 项目调度 Skill 目录');

  const stage = `${targetRoot}.stage-${randomUUID()}`;
  const backup = `${targetRoot}.backup-${randomUUID()}`;
  let hasBackup = false;
  try {
    await copyBundle(sourceRoot, stage);
    const current = await lstatOrNull(targetRoot);
    if (current) {
      if (!current.isDirectory() || current.isSymbolicLink()) {
        throw new Error('Codex project Skill target is not a plain directory');
      }
      await rename(targetRoot, backup);
      hasBackup = true;
    }
    await rename(stage, targetRoot);
    if (hasBackup) {
      await rm(backup, { recursive: true, force: true });
      hasBackup = false;
    }
  } catch (error) {
    if (hasBackup && !await lstatOrNull(targetRoot)) {
      await rename(backup, targetRoot).catch(() => {});
      hasBackup = false;
    }
    throw error;
  } finally {
    if (await lstatOrNull(stage)) await rm(stage, { recursive: true, force: true });
    if (hasBackup && await lstatOrNull(targetRoot)) {
      await rm(backup, { recursive: true, force: true });
    }
  }
};

export const createCodexProjectWorkspaceMaterializer = ({ softwareSkillsRoot }) => {
  const configuredSkillsRoot = resolve(softwareSkillsRoot);
  const inFlight = new Map();

  const materialize = async ({ projectId, projectName, projectRoot }) => {
    const id = validateProjectId(projectId);
    const name = validateDisplayName(projectName, 80);
    const root = await realpath(projectRoot);
    const skills = await inspectSoftwareSkills(join(configuredSkillsRoot, 'registry.json'));
    if (!isOutside(root, skills.skillsRoot) || !isOutside(skills.skillsRoot, root)) {
      throw new Error('software Skills overlap the project root');
    }

    const sourceRoot = dirname(skills.imagegenOrchestratorSkillPath);
    const workspaceRoot = join(root, '.ka', 'codex-projects', id, name);
    const targetRoot = join(workspaceRoot, '.agents', 'skills', ORCHESTRATOR_SKILL_ID);
    const sourceHash = await hashBundle(sourceRoot);
    let targetHash = null;
    try {
      targetHash = await hashBundle(targetRoot);
    } catch (error) {
      if (error?.code !== 'ENOENT' && !(error instanceof BundleShapeError)) throw error;
    }
    if (targetHash !== sourceHash) {
      await replaceBundle({ projectRoot: root, sourceRoot, targetRoot });
    }
    await writeJsonAtomic(join(workspaceRoot, '.ka-imagegen-project.json'), {
      version: 1,
      projectId: id,
      projectName: name,
      skillSha256: sourceHash
    });
    return realpath(workspaceRoot);
  };

  return (input) => {
    const key = `${input?.projectId ?? ''}\0${input?.projectName ?? ''}`;
    const pending = inFlight.get(key) ?? materialize(input).finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
    return pending;
  };
};
