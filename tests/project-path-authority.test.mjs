import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  createProjectPathAuthority,
  ProjectPathAuthorityError
} from '../src/server/project-storage/path-authority.mjs';

const makeRoot = async (t, prefix = 'ka-project-path-authority-') => {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
};

const expectCode = async (promise, code) => assert.rejects(
  promise,
  (error) => error instanceof ProjectPathAuthorityError && error.code === code
);

test('project path authority exposes named operations for existing and future project paths', async (t) => {
  const root = await makeRoot(t);
  const existingDirectory = join(root, 'state');
  const existingFile = join(existingDirectory, 'current.json');
  await mkdir(existingDirectory);
  await writeFile(existingFile, '{}');

  const authority = await createProjectPathAuthority({ rootPath: root });
  const canonicalDirectory = join(authority.projectRoot, 'state');
  assert.equal(await authority.existingDirectory(canonicalDirectory), canonicalDirectory);
  assert.equal(await authority.existingFile(join(canonicalDirectory, 'current.json')), join(canonicalDirectory, 'current.json'));
  assert.equal(await authority.prepareFile(join(canonicalDirectory, 'next.json')), join(canonicalDirectory, 'next.json'));
  const metrics = join(authority.projectRoot, '.ka', 'state', 'metrics');
  assert.equal(await authority.ensureDirectory(metrics), metrics);
  assert.equal((await lstat(metrics)).isDirectory(), true);
});

test('project path authority rejects escapes, missing parents and wrong entry kinds', async (t) => {
  const root = await makeRoot(t);
  const outside = await makeRoot(t, 'ka-project-path-outside-');
  await mkdir(join(root, 'directory'));
  await writeFile(join(root, 'file'), 'file');
  const authority = await createProjectPathAuthority(root);

  await expectCode(authority.existingFile(join(outside, 'escaped.json')), 'PROJECT_PATH_UNSAFE');
  await expectCode(authority.prepareFile(join(authority.projectRoot, 'missing', 'next.json')), 'PROJECT_PATH_MISSING');
  await expectCode(authority.existingFile(join(authority.projectRoot, 'directory')), 'PROJECT_PATH_UNSAFE');
  await expectCode(authority.existingDirectory(join(authority.projectRoot, 'file')), 'PROJECT_PATH_UNSAFE');
});

test('project path authority rejects a linked directory chain', async (t) => {
  const root = await makeRoot(t);
  const outside = await makeRoot(t, 'ka-project-path-link-outside-');
  const linked = join(root, 'linked');
  await writeFile(join(outside, 'outside.json'), '{}');
  try {
    await symlink(outside, linked, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error?.code)) {
      t.skip(`directory links unavailable: ${error.code}`);
      return;
    }
    throw error;
  }
  const authority = await createProjectPathAuthority(root);
  await expectCode(authority.existingFile(join(authority.projectRoot, 'linked', 'outside.json')), 'PROJECT_PATH_UNSAFE');
});

test('project path authority detects a project recreated at the same path', async (t) => {
  const root = await makeRoot(t);
  const moved = `${root}-moved`;
  t.after(() => rm(moved, { recursive: true, force: true }));
  const authority = await createProjectPathAuthority(root);
  await rename(root, moved);
  await mkdir(root);

  await expectCode(authority.assertCurrent(), 'PROJECT_ROOT_CHANGED');
});
