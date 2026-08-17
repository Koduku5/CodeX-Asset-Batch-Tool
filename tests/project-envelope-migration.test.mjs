import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  PROJECT_ENVELOPE_LAYOUT_OWNER,
  PROJECT_ENVELOPE_LAYOUT_VERSION,
  migrateProjectEnvelope
} from '../src/server/software-workspace/project-envelope.mjs';

const makeFixture = async (context) => {
  const softwareRoot = await mkdtemp(join(tmpdir(), 'ka-project-envelope-'));
  context.after(() => rm(softwareRoot, { recursive: true, force: true }));
  const projectRoot = join(softwareRoot, 'workspace', 'projects', 'alpha');
  await mkdir(join(projectRoot, 'state', 'gallery'), { recursive: true });
  await writeFile(join(projectRoot, 'project.json'), `${JSON.stringify({
    schemaVersion: 1,
    projectId: 'alpha',
    displayName: 'Alpha',
    createdAt: '2026-08-16T00:00:00.000Z'
  }, null, 2)}\n`, 'utf8');
  await writeFile(join(projectRoot, 'state', 'gallery', 'keep.json'), '{"keep":true}\n', 'utf8');
  return { softwareRoot, projectRoot };
};

const missing = async (target) => (await lstat(target).catch((error) => {
  if (error?.code === 'ENOENT') return null;
  throw error;
})) === null;

test('legacy project metadata and state migrate into one versioned .ka envelope', async (context) => {
  const fixture = await makeFixture(context);

  assert.deepEqual(await migrateProjectEnvelope(fixture.softwareRoot, fixture.projectRoot), {
    migrated: true,
    recovered: false,
    internalRoot: join(fixture.projectRoot, '.ka')
  });
  assert.deepEqual(JSON.parse(await readFile(join(fixture.projectRoot, '.ka', 'layout.json'), 'utf8')), {
    version: PROJECT_ENVELOPE_LAYOUT_VERSION,
    owner: PROJECT_ENVELOPE_LAYOUT_OWNER
  });
  assert.equal(
    await readFile(join(fixture.projectRoot, '.ka', 'state', 'gallery', 'keep.json'), 'utf8'),
    '{"keep":true}\n'
  );
  assert.equal(JSON.parse(await readFile(join(fixture.projectRoot, '.ka', 'project.json'), 'utf8')).projectId, 'alpha');
  assert.equal(await missing(join(fixture.projectRoot, 'project.json')), true);
  assert.equal(await missing(join(fixture.projectRoot, 'state')), true);
  assert.deepEqual(
    (await readdir(fixture.projectRoot)).filter((name) => name.startsWith('.ka.stage-') || name === '.ka-migration.json'),
    []
  );

  assert.deepEqual(await migrateProjectEnvelope(fixture.softwareRoot, fixture.projectRoot), {
    migrated: false,
    recovered: false,
    internalRoot: join(fixture.projectRoot, '.ka')
  });
});

test('an interrupted envelope move resumes from its journal without losing either source', async (context) => {
  const fixture = await makeFixture(context);
  let renameCount = 0;
  await assert.rejects(
    migrateProjectEnvelope(fixture.softwareRoot, fixture.projectRoot, {
      renameImpl: async (source, target) => {
        renameCount += 1;
        if (renameCount === 2) throw Object.assign(new Error('injected state move failure'), { code: 'EIO' });
        await rename(source, target);
      }
    }),
    /injected state move failure/u
  );
  assert.equal(await missing(join(fixture.projectRoot, 'project.json')), true);
  assert.equal((await lstat(join(fixture.projectRoot, 'state'))).isDirectory(), true);
  assert.equal((await lstat(join(fixture.projectRoot, '.ka-migration.json'))).isFile(), true);
  assert.equal((await readdir(fixture.projectRoot)).some((name) => name.startsWith('.ka.stage-')), true);

  const recovered = await migrateProjectEnvelope(fixture.softwareRoot, fixture.projectRoot);
  assert.equal(recovered.migrated, true);
  assert.equal(recovered.recovered, true);
  assert.equal(
    await readFile(join(fixture.projectRoot, '.ka', 'state', 'gallery', 'keep.json'), 'utf8'),
    '{"keep":true}\n'
  );
  assert.equal(await missing(join(fixture.projectRoot, '.ka-migration.json')), true);
});

test('mixed old and new envelope roots fail closed without deleting either copy', async (context) => {
  const fixture = await makeFixture(context);
  await mkdir(join(fixture.projectRoot, '.ka', 'state'), { recursive: true });
  await writeFile(join(fixture.projectRoot, '.ka', 'project.json'), '{"projectId":"other"}\n', 'utf8');
  await writeFile(join(fixture.projectRoot, '.ka', 'layout.json'), `${JSON.stringify({
    version: PROJECT_ENVELOPE_LAYOUT_VERSION,
    owner: PROJECT_ENVELOPE_LAYOUT_OWNER
  })}\n`, 'utf8');

  await assert.rejects(
    migrateProjectEnvelope(fixture.softwareRoot, fixture.projectRoot),
    (error) => error?.code === 'PROJECT_ENVELOPE_CONFLICT'
  );
  assert.equal((await lstat(join(fixture.projectRoot, 'state'))).isDirectory(), true);
  assert.equal((await lstat(join(fixture.projectRoot, '.ka', 'state'))).isDirectory(), true);
  assert.equal((await lstat(join(fixture.projectRoot, 'project.json'))).isFile(), true);
  assert.equal((await lstat(join(fixture.projectRoot, '.ka', 'project.json'))).isFile(), true);
});
