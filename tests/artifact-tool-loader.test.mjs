import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { loadArtifactTool } from '../engine/scripts/lib/load_artifact_tool.mjs';

test('artifact-tool loader treats CODEX_NODE_MODULES as the module directory itself', async (context) => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'ka-artifact-tool-root-'));
  context.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  const moduleRoot = path.join(fixtureRoot, 'node_modules');
  const packageRoot = path.join(moduleRoot, '@oai', 'artifact-tool');
  await mkdir(packageRoot, { recursive: true });
  await Promise.all([
    writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: '@oai/artifact-tool',
      version: '0.0.0-test',
      type: 'module',
      exports: './index.mjs'
    }), 'utf8'),
    writeFile(path.join(packageRoot, 'index.mjs'), 'export const runtimeMarker = "isolated-module-root";\n', 'utf8')
  ]);

  const previousModuleRoot = process.env.CODEX_NODE_MODULES;
  const previousNodePath = process.env.NODE_PATH;
  process.env.CODEX_NODE_MODULES = moduleRoot;
  delete process.env.NODE_PATH;
  try {
    const loaded = await loadArtifactTool();
    assert.equal(loaded.runtimeMarker, 'isolated-module-root');
  } finally {
    if (previousModuleRoot === undefined) delete process.env.CODEX_NODE_MODULES;
    else process.env.CODEX_NODE_MODULES = previousModuleRoot;
    if (previousNodePath === undefined) delete process.env.NODE_PATH;
    else process.env.NODE_PATH = previousNodePath;
  }
});

test('artifact-tool loader prioritizes the packaged KA_NODE_MODULES contract without cache fallback', async (context) => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'ka-packaged-artifact-tool-root-'));
  context.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  const moduleRoot = path.join(fixtureRoot, 'node_modules');
  const packageRoot = path.join(moduleRoot, '@oai', 'artifact-tool');
  await mkdir(packageRoot, { recursive: true });
  await Promise.all([
    writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: '@oai/artifact-tool', version: '0.0.0-test', type: 'module', exports: './index.mjs'
    }), 'utf8'),
    writeFile(path.join(packageRoot, 'index.mjs'), 'export const runtimeMarker = "packaged-module-root";\n', 'utf8')
  ]);

  const previousPackagedRoot = process.env.KA_NODE_MODULES;
  const previousCodexRoot = process.env.CODEX_NODE_MODULES;
  process.env.KA_NODE_MODULES = moduleRoot;
  process.env.CODEX_NODE_MODULES = path.join(fixtureRoot, 'missing-node_modules');
  try {
    const loaded = await loadArtifactTool();
    assert.equal(loaded.runtimeMarker, 'packaged-module-root');
  } finally {
    if (previousPackagedRoot === undefined) delete process.env.KA_NODE_MODULES;
    else process.env.KA_NODE_MODULES = previousPackagedRoot;
    if (previousCodexRoot === undefined) delete process.env.CODEX_NODE_MODULES;
    else process.env.CODEX_NODE_MODULES = previousCodexRoot;
  }
});
