import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  assertStableProjectRootIdentity,
  readStableProjectRootIdentity
} from '../engine/scripts/lib/pipeline_runtime.mjs';

test('shared pipeline root identity rejects a project recreated at the same path', async (context) => {
  const container = await mkdtemp(path.join(os.tmpdir(), 'ka-root-identity-'));
  context.after(() => rm(container, { recursive: true, force: true }));
  const root = path.join(container, 'project');
  const moved = path.join(container, 'project-old');
  await mkdir(root);
  const identity = await readStableProjectRootIdentity(root);
  await assert.doesNotReject(assertStableProjectRootIdentity(root, identity));

  await rename(root, moved);
  await mkdir(root);
  await assert.rejects(
    assertStableProjectRootIdentity(root, identity),
    /项目根身份已变化/u
  );
});
