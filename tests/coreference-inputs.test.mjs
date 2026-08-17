import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { canonicalSha256 } from '../engine/scripts/lib/pipeline_runtime.mjs';
import { coreferenceCachePaths } from '../engine/scripts/lib/asset-coreference-storage.mjs';
import {
  readCoreferenceCase,
  readCoreferenceRules,
  readResidualCase,
  readSemanticBridgePackage
} from '../src/server/codex-agent/coreference-inputs.mjs';


const ownershipManifest = {
  protocolVersion: 1,
  layoutVersion: 2,
  owner: 'screenplay-pipeline',
  sourceManifest: [{ name: 'source.txt', size: 1, sha256: 'a'.repeat(64) }],
  createdAt: '2026-08-14T00:00:00.000Z',
  updatedAt: '2026-08-14T00:00:00.000Z'
};

test('coreference Cache paths keep private stages under one subtree', () => {
  const paths = coreferenceCachePaths(join('C:\\', 'project', 'cache', 'screenplay'));
  assert.match(paths.candidates, /身份消解[\\/]候选$/u);
  assert.match(paths.scoutInputs, /身份消解[\\/]召回[\\/]输入$/u);
  assert.match(paths.resolverInputs, /身份消解[\\/]案件[\\/]输入$/u);
  assert.match(paths.residualResolverInputs, /身份消解[\\/]残余复查[\\/]案件[\\/]输入$/u);
  assert.match(paths.aliasLedger, /身份消解[\\/]账本[\\/]别名称呼\.json$/u);
});

test('resolver input is bound to the immutable case-package fingerprint', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-coreference-input-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const caseDirectory = join(root, 'cache', 'screenplay', '身份消解', '案件', '输入');
  await mkdir(caseDirectory, { recursive: true });
  await writeFile(
    join(root, 'cache', 'screenplay', 'screenplay-manifest.json'),
    JSON.stringify(ownershipManifest),
    'utf8'
  );
  const caseId = `CASE-${'a'.repeat(16)}`;
  const casePackage = {
    schemaVersion: 5,
    caseId,
    category: 'characters',
    candidates: [{ candidateId: 'one' }, { candidateId: 'two' }],
    aliasClaims: [],
    retrievalEdges: []
  };
  const target = join(caseDirectory, `${caseId}.json`);
  await writeFile(target, JSON.stringify(casePackage), 'utf8');
  const descriptor = {
    caseId,
    filename: `${caseId}.json`,
    candidateCount: 2,
    category: 'characters',
    caseSha256: canonicalSha256(casePackage)
  };

  const canonicalRoot = await realpath(root);
  assert.deepEqual(await readCoreferenceCase(canonicalRoot, descriptor), casePackage);

  await writeFile(target, JSON.stringify({ ...casePackage, category: 'extras' }), 'utf8');
  await assert.rejects(
    readCoreferenceCase(canonicalRoot, descriptor),
    (error) => error?.code === 'ANALYSIS_INPUT_INVALID'
  );
});

test('rules reader preserves legacy projects and validates bounded residual targeting', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-coreference-rules-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'assets', '剧本分析');
  await mkdir(directory, { recursive: true });
  const target = join(directory, '候选召回规则.json');
  await writeFile(target, JSON.stringify({
    version: 3,
    retrieval: { maxCaseCandidates: 40, maxPostingSize: 40 }
  }), 'utf8');
  const canonicalRoot = await realpath(root);
  const legacy = await readCoreferenceRules(canonicalRoot);
  assert.equal(legacy.semanticBridge, null);
  assert.equal(legacy.residualTargeting, null);

  await writeFile(target, JSON.stringify({
    version: 4,
    retrieval: { maxCaseCandidates: 40, maxPostingSize: 40 },
    semanticBridge: { maxComponentsPerPackage: 160, maxGroupComponents: 12 }
  }), 'utf8');
  assert.deepEqual((await readCoreferenceRules(canonicalRoot)).semanticBridge, {
    maxComponentsPerPackage: 160, maxGroupComponents: 12
  });

  const residualTargeting = {
    maxTargetsPerCandidate: 6,
    maxFeaturePostingSize: 80,
    minRetrievalScore: 48,
    minSharedNameBigrams: 2
  };
  await writeFile(target, JSON.stringify({
    version: 5,
    retrieval: { maxCaseCandidates: 40, maxPostingSize: 40 },
    semanticBridge: { maxComponentsPerPackage: 160, maxGroupComponents: 12 },
    residualTargeting
  }), 'utf8');
  assert.deepEqual(
    (await readCoreferenceRules(canonicalRoot)).residualTargeting,
    residualTargeting
  );
  await writeFile(target, JSON.stringify({
    version: 5,
    retrieval: { maxCaseCandidates: 40, maxPostingSize: 40 },
    semanticBridge: { maxComponentsPerPackage: 160, maxGroupComponents: 12 },
    residualTargeting: { ...residualTargeting, minRetrievalScore: 101 }
  }), 'utf8');
  await assert.rejects(
    readCoreferenceRules(canonicalRoot),
    (error) => error?.code === 'ANALYSIS_INPUT_INVALID'
  );
});

test('semantic bridge input is bound to its immutable package fingerprint', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-semantic-bridge-input-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const packageDirectory = join(root, 'cache', 'screenplay', '身份消解', '召回', '输入');
  await mkdir(packageDirectory, { recursive: true });
  await writeFile(
    join(root, 'cache', 'screenplay', 'screenplay-manifest.json'),
    JSON.stringify(ownershipManifest),
    'utf8'
  );
  const bridgeId = `BRIDGE-${'b'.repeat(16)}`;
  const bridgePackage = {
    schemaVersion: 2,
    bridgeId,
    bucket: 'subjects',
    maxGroupComponents: 12,
    components: [1, 2].map((episode) => ({
      componentId: `COMP-${String(episode).repeat(16)}`,
      bucket: 'subjects', episodes: [episode], candidates: []
    })),
    identityFacts: []
  };
  const target = join(packageDirectory, `${bridgeId}.json`);
  await writeFile(target, JSON.stringify(bridgePackage), 'utf8');
  const descriptor = {
    bridgeId,
    filename: `${bridgeId}.json`,
    bucket: 'subjects',
    componentCount: 2,
    bridgeSha256: canonicalSha256(bridgePackage)
  };
  const canonicalRoot = await realpath(root);
  assert.deepEqual(
    await readSemanticBridgePackage(canonicalRoot, descriptor), bridgePackage
  );
  await writeFile(target, JSON.stringify({ ...bridgePackage, bucket: 'props' }), 'utf8');
  await assert.rejects(
    readSemanticBridgePackage(canonicalRoot, descriptor),
    (error) => error?.code === 'ANALYSIS_INPUT_INVALID'
  );
});

test('second-round RCASE input is read only from the bounded residual resolver path', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-residual-case-input-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const caseDirectory = join(
    root, 'cache', 'screenplay', '身份消解', '残余复查', '案件', '输入'
  );
  await mkdir(caseDirectory, { recursive: true });
  await writeFile(
    join(root, 'cache', 'screenplay', 'screenplay-manifest.json'),
    JSON.stringify(ownershipManifest),
    'utf8'
  );
  const caseId = `RCASE-${'c'.repeat(16)}`;
  const casePackage = {
    schemaVersion: 6,
    round: 1,
    firstRoundFingerprint: 'd'.repeat(64),
    caseId,
    category: 'props',
    candidates: [{ candidateId: 'left' }, { candidateId: 'right' }],
    aliasClaims: [],
    retrievalEdges: []
  };
  const target = join(caseDirectory, `${caseId}.json`);
  await writeFile(target, JSON.stringify(casePackage), 'utf8');
  const descriptor = {
    caseId,
    filename: `${caseId}.json`,
    round: 1,
    candidateCount: 2,
    category: 'props',
    caseSha256: canonicalSha256(casePackage)
  };
  const canonicalRoot = await realpath(root);
  assert.deepEqual(await readResidualCase(canonicalRoot, descriptor), casePackage);

  await writeFile(target, JSON.stringify({ ...casePackage, round: 2 }), 'utf8');
  await assert.rejects(
    readResidualCase(canonicalRoot, descriptor),
    (error) => error?.code === 'ANALYSIS_INPUT_INVALID'
  );
});
