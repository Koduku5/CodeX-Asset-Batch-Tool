import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { canonicalSha256 } from '../engine/scripts/lib/pipeline_runtime.mjs';
import { readCoreferenceCase } from '../src/server/codex-agent/coreference-inputs.mjs';


const ownershipManifest = {
  protocolVersion: 1,
  layoutVersion: 2,
  owner: 'screenplay-pipeline',
  sourceManifest: [{ name: 'source.txt', size: 1, sha256: 'a'.repeat(64) }],
  createdAt: '2026-08-14T00:00:00.000Z',
  updatedAt: '2026-08-14T00:00:00.000Z'
};

test('resolver input is bound to the immutable case-package fingerprint', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-coreference-input-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const caseDirectory = join(root, 'cache', 'screenplay', '身份案件');
  await mkdir(caseDirectory, { recursive: true });
  await writeFile(
    join(root, 'cache', 'screenplay', 'screenplay-manifest.json'),
    JSON.stringify(ownershipManifest),
    'utf8'
  );
  const caseId = `CASE-${'a'.repeat(16)}`;
  const casePackage = {
    schemaVersion: 1,
    caseId,
    category: 'characters',
    candidates: [{ candidateId: 'one' }, { candidateId: 'two' }],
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
