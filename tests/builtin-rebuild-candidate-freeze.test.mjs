import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  freezeBuiltinGenerationCandidates
} from '../src/server/builtin-batch/candidate-freeze.mjs';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const softwareScriptsRoot = path.join(repositoryRoot, 'engine', 'scripts');

const preset = Object.freeze({
  version: 9,
  confirmedAt: '2026-08-28T00:00:00.000Z',
  completionPolicy: 'rebuild',
  generationLimit: 7,
  builtinConcurrency: 3,
  enabledSheets: Object.freeze(['角色', '场景'])
});

test('rebuild candidate discovery forwards one exact sealed preset identity', async (context) => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'ka-rebuild-freeze-'));
  context.after(() => rm(projectRoot, { recursive: true, force: true }));
  await mkdir(path.join(projectRoot, 'cache', 'screenplay'), { recursive: true });
  let buildInput;
  let readInput;
  const pendingRunId = `builtin-run-${'a'.repeat(32)}`;
  const batchFingerprint = 'b'.repeat(64);
  const candidateFingerprint = 'c'.repeat(64);
  const createdAt = '2026-08-28T00:00:01.000Z';
  const snapshot = await freezeBuiltinGenerationCandidates({
    projectRoot,
    softwareScriptsRoot,
    pendingRunId,
    preset,
    batchFingerprint,
    createdAt,
    async runBuildQueue(input) { buildInput = input; },
    async readSnapshot(input) {
      readInput = input;
      return {
        version: 1,
        runId: pendingRunId,
        batchConfirmedAt: preset.confirmedAt,
        batchFingerprint,
        completionPolicy: 'rebuild',
        generationLimit: 7,
        enabledSheets: ['角色', '场景'],
        analysisConcurrency: 3,
        createdAt,
        candidateFingerprint,
        candidates: []
      };
    }
  });

  assert.equal(buildInput.explicitBuiltinPreset, preset);
  assert.deepEqual(buildInput.freezeCandidateRequest, {
    version: 1,
    runId: pendingRunId,
    batchConfirmedAt: preset.confirmedAt,
    batchFingerprint,
    completionPolicy: 'rebuild',
    generationLimit: 7,
    enabledSheets: ['角色', '场景'],
    analysisConcurrency: 3,
    createdAt
  });
  assert.match(buildInput.nodeRunner, /engine[\\/]scripts[\\/]commands[\\/]node\.ps1$/u);
  assert.match(
    buildInput.buildScript,
    /engine[\\/]scripts[\\/]pipeline[\\/]build_image_queue\.mjs$/u
  );
  assert.equal(
    buildInput.catalogPath,
    path.join(projectRoot, 'assets', '图片生成', 'prompts', 'catalog.json')
  );
  assert.equal(
    readInput.builtinGenerationRoot,
    path.join(await realpath(projectRoot), 'cache', 'screenplay', '内置出图')
  );
  assert.equal(snapshot.candidateFingerprint, candidateFingerprint);
});

test('rebuild candidate discovery rejects a snapshot from another click identity', async (context) => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'ka-rebuild-freeze-'));
  context.after(() => rm(projectRoot, { recursive: true, force: true }));
  await mkdir(path.join(projectRoot, 'cache', 'screenplay'), { recursive: true });
  await assert.rejects(freezeBuiltinGenerationCandidates({
    projectRoot,
    softwareScriptsRoot,
    pendingRunId: `builtin-run-${'d'.repeat(32)}`,
    preset,
    batchFingerprint: 'e'.repeat(64),
    createdAt: '2026-08-28T00:00:01.000Z',
    async runBuildQueue() {},
    async readSnapshot() {
      return {
        runId: `builtin-run-${'f'.repeat(32)}`,
        batchConfirmedAt: preset.confirmedAt,
        batchFingerprint: 'e'.repeat(64),
        completionPolicy: 'rebuild',
        generationLimit: 7,
        enabledSheets: ['角色', '场景'],
        analysisConcurrency: 3,
        createdAt: '2026-08-28T00:00:01.000Z',
        candidateFingerprint: '0'.repeat(64),
        candidates: []
      };
    }
  }), { code: 'FROZEN_CANDIDATE_SNAPSHOT_MISMATCH' });
});
