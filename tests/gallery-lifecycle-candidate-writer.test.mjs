import assert from 'node:assert/strict';
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createLifecycleCandidateWriter } from '../src/server/gallery/lifecycle-candidate-writer.mjs';
import { fileIdentity } from '../src/server/gallery/publication-identity.mjs';

const BLOB = Buffer.from('owned lifecycle candidate bytes');

const makeJunctionFixture = async (context, label) => {
  if (process.platform !== 'win32') {
    context.skip('Windows junction semantics only');
    return null;
  }
  const root = await mkdtemp(join(tmpdir(), `ka-lifecycle-candidate-${label}-`));
  const outside = await mkdtemp(join(tmpdir(), `ka-lifecycle-candidate-outside-${label}-`));
  context.after(() => rm(root, { recursive: true, force: true }));
  context.after(() => rm(outside, { recursive: true, force: true }));
  const parent = join(root, 'delivery');
  try {
    await symlink(outside, parent, 'junction');
  } catch (error) {
    if (['EACCES', 'EPERM'].includes(error?.code)) {
      context.skip('Windows policy does not permit creating a directory junction');
      return null;
    }
    throw error;
  }
  const blobAbsolute = join(root, 'blob.png');
  await writeFile(blobAbsolute, BLOB);
  return {
    root,
    outside,
    blobAbsolute,
    candidate: {
      absolute: join(parent, 'candidate.tmp'),
      relative: 'delivery/candidate.tmp'
    }
  };
};

const conflict = (error) => {
  assert.ok([
    'GALLERY_DELETE_OUTPUT_CONFLICT',
    'GALLERY_PATH_UNSAFE',
    'GALLERY_LIFECYCLE_RECOVERY_REQUIRED'
  ].includes(error?.code));
  return true;
};

for (const [phase, nextPhase] of [
  ['preparing', 'writing'],
  ['resetting', 'rewriting']
]) {
  test(`lifecycle candidate ${phase} reserve never follows an output junction`, async (context) => {
    const fixture = await makeJunctionFixture(context, phase);
    if (!fixture) return;
    let state = {
      phase,
      candidateReservationToken: `${phase}-owner-token`,
      candidateIdentity: null,
      publishedIdentity: null
    };
    const writer = createLifecycleCandidateWriter({
      context: { projectRoot: fixture.root },
      candidate: fixture.candidate,
      blobAbsolute: fixture.blobAbsolute,
      getState: () => state,
      persistState: async (next) => { state = next; },
      captureOwnedPng: async () => { throw new Error('candidate must not be captured'); },
      lifecycleFault: async () => {}
    });

    await assert.rejects(writer.reserveCandidate(nextPhase), conflict);
    await assert.rejects(access(join(fixture.outside, 'candidate.tmp')), { code: 'ENOENT' });
  });
}

test('lifecycle candidate rewrite never truncates through an output junction', async (context) => {
  const fixture = await makeJunctionFixture(context, 'rewrite');
  if (!fixture) return;
  const outsideCandidate = join(fixture.outside, 'candidate.tmp');
  const reservation = Buffer.from('journal-owned reservation');
  await writeFile(outsideCandidate, reservation);
  let state = {
    phase: 'writing',
    candidateReservationToken: null,
    candidateIdentity: fileIdentity(await lstat(outsideCandidate, { bigint: true })),
    publishedIdentity: null,
    next: { snapshot: { sha256: 'unused' } }
  };
  const writer = createLifecycleCandidateWriter({
    context: { projectRoot: fixture.root },
    candidate: fixture.candidate,
    blobAbsolute: fixture.blobAbsolute,
    getState: () => state,
    persistState: async (next) => { state = next; },
    captureOwnedPng: async () => ({
      identity: fileIdentity(await lstat(outsideCandidate, { bigint: true }))
    }),
    lifecycleFault: async () => {}
  });

  await assert.rejects(writer.finishCandidateWrite('prepared'), conflict);
  assert.deepEqual(await readFile(outsideCandidate), reservation);
});

test('lifecycle candidate reserve and write stay bound to the journaled file object', async (context) => {
  if (process.platform !== 'win32') {
    context.skip('Windows exact private-file semantics only');
    return;
  }
  const root = await mkdtemp(join(tmpdir(), 'ka-lifecycle-candidate-success-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const parent = join(root, 'delivery');
  await mkdir(parent);
  const blobAbsolute = join(root, 'blob.png');
  await writeFile(blobAbsolute, BLOB);
  const candidate = {
    absolute: join(parent, 'candidate.tmp'),
    relative: 'delivery/candidate.tmp'
  };
  let state = {
    phase: 'preparing',
    candidateReservationToken: 'journal-owner-token',
    candidateIdentity: null,
    publishedIdentity: null,
    next: { snapshot: { sha256: 'unused' } }
  };
  const writer = createLifecycleCandidateWriter({
    context: { projectRoot: root },
    candidate,
    blobAbsolute,
    getState: () => state,
    persistState: async (next) => { state = next; },
    captureOwnedPng: async () => ({
      identity: fileIdentity(await lstat(candidate.absolute, { bigint: true }))
    }),
    lifecycleFault: async () => {}
  });

  assert.equal(await writer.reserveCandidate('writing'), true);
  const reservedIdentity = state.candidateIdentity;
  assert.equal(await writer.finishCandidateWrite('prepared'), true);
  assert.equal(state.phase, 'prepared');
  assert.equal(state.candidateIdentity.inoExact, reservedIdentity.inoExact);
  assert.deepEqual(await readFile(candidate.absolute), BLOB);
});
