import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  MANAGED_CODEX_RETENTION_MS,
  MANAGED_CODEX_WARNING_PREFIX,
  MANAGED_CODEX_WORKSPACE_BASENAME,
  MANAGED_CODEX_WORKSPACE_IDENTITY_FILENAME,
  MANAGED_CODEX_WORKSPACE_IDENTITY_JSON,
  MANAGED_CODEX_WORKSPACE_README,
  MANAGED_CODEX_WORKSPACE_README_FILENAME,
  ManagedCodexWorkspaceError,
  buildManagedThreadTitle,
  buildManagedWarningPrefixedInput,
  createManagedCodexWorkspace,
  resolveShortManagedProjectId
} from '../src/server/managed-codex-workspace.mjs';

const makeRoot = async (context, prefix = 'ka-managed-codex-') => {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  context.after(() => rm(root, { recursive: true, force: true }));
  return root;
};

const identity = ({
  projectId = 'project-a',
  lane = 'generation',
  executionId = 'execution-aaaaaaaa',
  claimId = 'claim-aaaaaaaa'
} = {}) => ({ projectId, lane, executionId, claimId });

const retention = (overrides = {}) => ({
  version: 1,
  ...identity(),
  evidenceState: 'discarded',
  discardedAt: '2026-08-20T00:00:00.000Z',
  ...overrides
});

const retirementAuthorization = (candidate, decision = 'retired_unreferenced', overrides = {}) => ({
  version: 1,
  authorizationType: 'atomic-reference-retirement',
  decision,
  projectId: candidate.projectId,
  lane: candidate.lane,
  executionId: candidate.executionId,
  claimId: candidate.claimId,
  discardedAt: candidate.discardedAt,
  retirementId: decision === 'retired_unreferenced' ? `retirement-${candidate.claimId}` : null,
  retiredAt: decision === 'retired_unreferenced' ? '2026-08-28T00:00:00.000Z' : null,
  ...overrides
});

const assertBlocked = async (action, code, {
  scope = 'global',
  state = 'environment_blocked'
} = {}) => assert.rejects(action, (error) => {
  assert.equal(error instanceof ManagedCodexWorkspaceError, true);
  assert.equal(error.code, code);
  assert.equal(error.scope, scope);
  assert.equal(error.state, state);
  assert.deepEqual(Object.keys(error.toJSON()).sort(), [
    'code', 'message', 'scope', 'state', 'version'
  ]);
  return true;
});

test('all projects share one exact managed cwd and deterministic ID-only staging paths', async (context) => {
  const root = await makeRoot(context);
  const applicationStateRoot = path.join(root, 'KA Asset Batch');
  const workspace = createManagedCodexWorkspace({ applicationStateRoot });
  const prepared = await workspace.prepare();
  const first = await workspace.prepareClaimStaging({
    ...identity(),
    projectName: '绝不能进入路径的业务项目名'
  });
  const second = await workspace.prepareClaimStaging(identity({
    projectId: 'project-b',
    lane: 'gallery-revision',
    executionId: 'execution-bbbbbbbb',
    claimId: 'claim-bbbbbbbb'
  }));

  assert.equal(path.basename(prepared.workspaceRoot), MANAGED_CODEX_WORKSPACE_BASENAME);
  assert.equal(first.workspaceRoot, second.workspaceRoot);
  assert.equal(first.workspaceRoot, path.join(applicationStateRoot, MANAGED_CODEX_WORKSPACE_BASENAME));
  assert.equal(first.stagingPath, path.join(
    first.workspaceRoot,
    'projects',
    'project-a',
    'generation',
    'execution-aaaaaaaa',
    'claim-aaaaaaaa'
  ));
  assert.equal(first.stagingPath.includes('绝不能进入路径的业务项目名'), false);
  assert.deepEqual(workspace.stagingPathFor(identity()), {
    ...identity(),
    stagingPath: first.stagingPath
  });
  assert.equal(
    await readFile(path.join(first.workspaceRoot, MANAGED_CODEX_WORKSPACE_README_FILENAME), 'utf8'),
    MANAGED_CODEX_WORKSPACE_README
  );
  assert.equal(
    await readFile(path.join(first.workspaceRoot, MANAGED_CODEX_WORKSPACE_IDENTITY_FILENAME), 'utf8'),
    MANAGED_CODEX_WORKSPACE_IDENTITY_JSON
  );
});

test('two workspace factories publish identical immutable identity files concurrently and both succeed', async (context) => {
  const root = await makeRoot(context);
  const applicationStateRoot = path.join(root, 'KA Asset Batch');
  const gates = new Map();
  const concurrentLink = async (source, target) => {
    if ([
      MANAGED_CODEX_WORKSPACE_README_FILENAME,
      MANAGED_CODEX_WORKSPACE_IDENTITY_FILENAME
    ].includes(path.basename(target))) {
      let gate = gates.get(target);
      if (!gate) {
        let release;
        gate = { count: 0, promise: new Promise((resolve) => { release = resolve; }), release };
        gates.set(target, gate);
      }
      gate.count += 1;
      if (gate.count === 2) gate.release();
      await gate.promise;
    }
    return link(source, target);
  };
  const first = createManagedCodexWorkspace({
    applicationStateRoot,
    fileSystem: { link: concurrentLink }
  });
  const second = createManagedCodexWorkspace({
    applicationStateRoot,
    fileSystem: { link: concurrentLink }
  });

  const [preparedFirst, preparedSecond] = await Promise.all([
    first.prepare(),
    second.prepare()
  ]);
  assert.equal(preparedFirst.workspaceRoot, preparedSecond.workspaceRoot);
  assert.equal(
    await readFile(preparedFirst.readmePath, 'utf8'),
    MANAGED_CODEX_WORKSPACE_README
  );
  assert.equal(
    await readFile(preparedFirst.identityPath, 'utf8'),
    MANAGED_CODEX_WORKSPACE_IDENTITY_JSON
  );
});

test('a concurrent EEXIST publication with different immutable bytes remains blocked', async (context) => {
  const root = await makeRoot(context);
  let injectedConflict = false;
  const workspace = createManagedCodexWorkspace({
    applicationStateRoot: path.join(root, 'KA Asset Batch'),
    fileSystem: {
      link: async (source, target) => {
        if (!injectedConflict
          && path.basename(target) === MANAGED_CODEX_WORKSPACE_README_FILENAME) {
          injectedConflict = true;
          await writeFile(target, 'conflicting concurrent publisher', { flag: 'wx' });
          const error = new Error('target already exists');
          error.code = 'EEXIST';
          throw error;
        }
        return link(source, target);
      }
    }
  });
  await assertBlocked(
    () => workspace.prepare(),
    'MANAGED_WORKSPACE_IDENTITY_MISMATCH'
  );
});

test('root, IDs and lanes reject fallback, traversal, absolute and control-character input', async (context) => {
  const root = await makeRoot(context);
  assert.throws(
    () => createManagedCodexWorkspace({ applicationStateRoot: undefined }),
    { code: 'INVALID_MANAGED_WORKSPACE_ROOT' }
  );
  assert.throws(
    () => createManagedCodexWorkspace({
      applicationStateRoot: `${root}${path.sep}a${path.sep}..${path.sep}b`
    }),
    { code: 'INVALID_MANAGED_WORKSPACE_ROOT' }
  );
  const workspace = createManagedCodexWorkspace({
    applicationStateRoot: path.join(root, 'KA Asset Batch')
  });
  for (const projectId of ['../project', '/absolute', 'C:\\absolute', 'project\nname']) {
    assert.throws(
      () => workspace.stagingPathFor(identity({ projectId })),
      { code: 'INVALID_MANAGED_WORKSPACE_ID' }
    );
  }
  for (const claimId of ['../claim', '/claim', 'claim\\child', 'claim\u0000id']) {
    assert.throws(
      () => workspace.stagingPathFor(identity({ claimId })),
      { code: 'INVALID_MANAGED_WORKSPACE_ID' }
    );
  }
  assert.throws(
    () => workspace.stagingPathFor(identity({ lane: 'classification' })),
    { code: 'INVALID_MANAGED_WORKSPACE_LANE' }
  );
});

test('README or identity mutation fails closed instead of being silently repaired', async (context) => {
  const root = await makeRoot(context);
  const make = (name) => createManagedCodexWorkspace({
    applicationStateRoot: path.join(root, name)
  });

  const readmeWorkspace = make('readme-state');
  const readmePrepared = await readmeWorkspace.prepare();
  const readmePath = path.join(readmePrepared.workspaceRoot, MANAGED_CODEX_WORKSPACE_README_FILENAME);
  await chmod(readmePath, 0o600);
  await writeFile(readmePath, 'mutated', 'utf8');
  await assertBlocked(
    () => readmeWorkspace.prepare(),
    'MANAGED_WORKSPACE_IDENTITY_MISMATCH'
  );

  const identityWorkspace = make('identity-state');
  const identityPrepared = await identityWorkspace.prepare();
  const identityPath = path.join(
    identityPrepared.workspaceRoot,
    MANAGED_CODEX_WORKSPACE_IDENTITY_FILENAME
  );
  await chmod(identityPath, 0o600);
  await writeFile(identityPath, `${MANAGED_CODEX_WORKSPACE_IDENTITY_JSON} `, 'utf8');
  await assertBlocked(
    () => identityWorkspace.prepare(),
    'MANAGED_WORKSPACE_IDENTITY_MISMATCH'
  );
});

test('unwritable and reparse-point workspace chains are typed global environment blocks', async (context) => {
  const root = await makeRoot(context);
  const blockedRoot = path.join(root, 'blocked-state');
  const unwritable = createManagedCodexWorkspace({
    applicationStateRoot: blockedRoot,
    fileSystem: {
      open: async () => {
        const error = new Error('denied');
        error.code = 'EACCES';
        throw error;
      }
    }
  });
  await assertBlocked(() => unwritable.prepare(), 'MANAGED_WORKSPACE_UNWRITABLE');

  const reparseRoot = path.join(root, 'reparse-state');
  const reparse = createManagedCodexWorkspace({
    applicationStateRoot: reparseRoot,
    isReparsePoint: (_info, target) => path.resolve(target) === path.resolve(reparseRoot)
  });
  await assertBlocked(
    () => reparse.prepare(),
    'UNSAFE_MANAGED_WORKSPACE_REPARSE_POINT'
  );
});

test('Windows EPERM is idempotent only when immutable files are already read-only', async (context) => {
  const root = await makeRoot(context);
  const applicationStateRoot = path.join(root, 'readonly-eperm-state');
  const initial = createManagedCodexWorkspace({ applicationStateRoot });
  const prepared = await initial.prepare();
  const epermWhenAlreadyReadOnly = async (target, mode) => {
    const info = await lstat(target);
    if ((info.mode & 0o222) === 0) {
      const error = new Error('already read-only');
      error.code = 'EPERM';
      throw error;
    }
    return chmod(target, mode);
  };
  const idempotent = createManagedCodexWorkspace({
    applicationStateRoot,
    fileSystem: { chmod: epermWhenAlreadyReadOnly }
  });
  const staging = await idempotent.prepareClaimStaging(identity());
  assert.equal(staging.projectId, 'project-a');

  const readmePath = path.join(
    prepared.workspaceRoot,
    MANAGED_CODEX_WORKSPACE_README_FILENAME
  );
  await chmod(readmePath, 0o600);
  const unsafe = createManagedCodexWorkspace({
    applicationStateRoot,
    fileSystem: {
      chmod: async () => {
        const error = new Error('cannot enforce read-only');
        error.code = 'EPERM';
        throw error;
      }
    }
  });
  await assertBlocked(() => unsafe.prepare(), 'MANAGED_WORKSPACE_UNWRITABLE');
});

test('a different canonical string cannot be accepted when Windows file identity is unavailable', async (context) => {
  const root = await makeRoot(context);
  const applicationStateRoot = path.join(root, 'zero-file-id-state');
  const alias = `${applicationStateRoot}-canonical-alias`;
  const zeroIdentity = (info) => new Proxy(info, {
    get(target, property) {
      if (property === 'dev' || property === 'ino') return 0;
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  const workspace = createManagedCodexWorkspace({
    applicationStateRoot,
    fileSystem: {
      lstat: async (target) => {
        if (path.resolve(target) === path.resolve(alias)) {
          return zeroIdentity(await lstat(applicationStateRoot));
        }
        const info = await lstat(target);
        return path.resolve(target) === path.resolve(applicationStateRoot)
          ? zeroIdentity(info)
          : info;
      },
      realpath: async (target) => path.resolve(target) === path.resolve(applicationStateRoot)
        ? alias
        : realpath(target)
    }
  });
  await assertBlocked(
    () => workspace.prepare(),
    'MANAGED_FILE_IDENTITY_UNAVAILABLE'
  );
});

test('an actual symlink or junction in the application-state chain is rejected when supported', async (context) => {
  const root = await makeRoot(context);
  const actual = path.join(root, 'actual');
  const linked = path.join(root, 'linked');
  await mkdir(actual);
  try {
    await symlink(actual, linked, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error?.code)) {
      context.skip(`symlink creation is unavailable: ${error.code}`);
      return;
    }
    throw error;
  }
  const workspace = createManagedCodexWorkspace({ applicationStateRoot: linked });
  await assertBlocked(
    () => workspace.prepare(),
    'UNSAFE_MANAGED_WORKSPACE_REPARSE_POINT'
  );
});

test('source/reference copy binds full staging identity and verifies source and destination SHA-256', async (context) => {
  const root = await makeRoot(context);
  const sourceRoot = path.join(root, 'business-project-with-a-display-name');
  await mkdir(sourceRoot);
  const sourcePath = path.join(sourceRoot, '角色名称-不得进入托管路径.png');
  const sourceBytes = Buffer.from('safe-image-payload');
  await writeFile(sourcePath, sourceBytes);
  const workspace = createManagedCodexWorkspace({
    applicationStateRoot: path.join(root, 'KA Asset Batch'),
    now: () => new Date('2026-08-28T01:02:03.000Z')
  });
  const expectedSourceFingerprint = await workspace.captureSourceFingerprint(sourcePath);
  const copied = await workspace.copyInput({
    ...identity(),
    inputId: 'primary-01',
    inputRole: 'source',
    fileExtension: 'png',
    sourcePath,
    expectedSourceFingerprint
  });

  assert.deepEqual(await readFile(copied.inputPath), sourceBytes);
  assert.equal(copied.inputPath.includes('角色名称'), false);
  assert.equal(copied.inputPath.includes('business-project-with-a-display-name'), false);
  assert.deepEqual(Object.keys(copied.receipt).sort(), [
    'claimId', 'copiedAt', 'destination', 'executionId', 'inputId', 'inputRole', 'lane',
    'projectId', 'sourceFingerprint', 'version'
  ]);
  assert.equal(copied.receipt.projectId, 'project-a');
  assert.equal(copied.receipt.lane, 'generation');
  assert.equal(copied.receipt.executionId, 'execution-aaaaaaaa');
  assert.equal(copied.receipt.claimId, 'claim-aaaaaaaa');
  assert.equal(copied.receipt.sourceFingerprint.sha256, expectedSourceFingerprint.sha256);
  assert.equal(copied.receipt.destination.sha256, expectedSourceFingerprint.sha256);
  assert.equal(copied.receipt.destination.relativePath, 'inputs/source-primary-01.png');
  assert.equal(copied.receipt.copiedAt, '2026-08-28T01:02:03.000Z');

  const repeated = await workspace.copyInput({
    ...identity(),
    inputId: 'primary-01',
    inputRole: 'source',
    fileExtension: 'png',
    sourcePath,
    expectedSourceFingerprint
  });
  assert.deepEqual(repeated.receipt, copied.receipt);

  const differentSourcePath = path.join(sourceRoot, 'different-source.png');
  await writeFile(differentSourcePath, 'different-image-payload', 'utf8');
  await assertBlocked(
    () => workspace.copyInput({
      ...identity(),
      inputId: 'primary-01',
      inputRole: 'source',
      fileExtension: 'png',
      sourcePath: differentSourcePath
    }),
    'MANAGED_INPUT_RECEIPT_MISMATCH',
    { scope: 'claim', state: 'integrity_blocked' }
  );

  await writeFile(sourcePath, 'changed-after-copy', 'utf8');
  const changedFingerprint = await workspace.captureSourceFingerprint(sourcePath);
  await assertBlocked(
    () => workspace.copyInput({
      ...identity({ claimId: 'claim-bbbbbbbb' }),
      inputId: 'reference-01',
      inputRole: 'reference',
      fileExtension: 'png',
      sourcePath,
      expectedSourceFingerprint
    }),
    'SOURCE_FINGERPRINT_MISMATCH',
    { scope: 'claim', state: 'integrity_blocked' }
  );
  assert.notEqual(changedFingerprint.sha256, expectedSourceFingerprint.sha256);
});

test('a source fingerprint change between pre/post snapshots blocks publication atomically', async (context) => {
  const root = await makeRoot(context);
  const sourcePath = path.join(root, 'source.png');
  await writeFile(sourcePath, 'before', 'utf8');
  let snapshots = 0;
  const workspace = createManagedCodexWorkspace({
    applicationStateRoot: path.join(root, 'KA Asset Batch'),
    captureSourceSnapshot: async (target, { captureDefault }) => {
      const snapshot = await captureDefault(target);
      snapshots += 1;
      if (snapshots === 1) await writeFile(target, 'after', 'utf8');
      return snapshot;
    }
  });
  await assertBlocked(
    () => workspace.copyInput({
      ...identity(),
      inputId: 'primary',
      inputRole: 'source',
      fileExtension: 'png',
      sourcePath
    }),
    'SOURCE_CHANGED_DURING_COPY',
    { scope: 'claim', state: 'integrity_blocked' }
  );
  const staging = workspace.stagingPathFor(identity());
  const target = path.join(staging.stagingPath, 'inputs', 'source-primary.png');
  await assert.rejects(() => lstat(target), { code: 'ENOENT' });
});

test('a forged destination and receipt cannot diverge from the bound source content identity', async (context) => {
  const root = await makeRoot(context);
  const sourcePath = path.join(root, 'source-a.png');
  await writeFile(sourcePath, 'source-a-bytes', 'utf8');
  const workspace = createManagedCodexWorkspace({
    applicationStateRoot: path.join(root, 'KA Asset Batch'),
    now: () => new Date('2026-08-28T00:00:00.000Z')
  });
  const copied = await workspace.copyInput({
    ...identity(),
    inputId: 'forgery-check',
    inputRole: 'source',
    fileExtension: 'png',
    sourcePath
  });
  const forgedBytes = Buffer.from('source-b-forged-bytes');
  const forgedReceipt = JSON.parse(await readFile(copied.receiptPath, 'utf8'));
  forgedReceipt.destination.sha256 = createHash('sha256').update(forgedBytes).digest('hex');
  forgedReceipt.destination.byteLength = forgedBytes.length;
  await chmod(copied.inputPath, 0o600);
  await chmod(copied.receiptPath, 0o600);
  await writeFile(copied.inputPath, forgedBytes);
  await writeFile(copied.receiptPath, `${JSON.stringify(forgedReceipt, null, 2)}\n`, 'utf8');

  await assertBlocked(
    () => workspace.copyInput({
      ...identity(),
      inputId: 'forgery-check',
      inputRole: 'source',
      fileExtension: 'png',
      sourcePath
    }),
    'MANAGED_INPUT_RECEIPT_MISMATCH',
    { scope: 'claim', state: 'integrity_blocked' }
  );
  assert.deepEqual(await readFile(copied.inputPath), forgedBytes);
});

test('an opened source handle must still identify the declared path across a parent-junction open race', async (context) => {
  const root = await makeRoot(context);
  const declaredParent = path.join(root, 'declared-parent');
  const hiddenParent = path.join(root, 'declared-parent-hidden');
  const externalParent = path.join(root, 'external-parent');
  const filename = 'source.png';
  await mkdir(declaredParent);
  await mkdir(externalParent);
  await writeFile(path.join(declaredParent, filename), 'declared-source-a', 'utf8');
  await writeFile(path.join(externalParent, filename), 'external-source-b', 'utf8');
  const probeLink = path.join(root, 'junction-probe');
  try {
    await symlink(externalParent, probeLink, process.platform === 'win32' ? 'junction' : 'dir');
    await unlink(probeLink);
  } catch (error) {
    await rm(probeLink, { recursive: true, force: true }).catch(() => {});
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error?.code)) {
      context.skip(`junction creation is unavailable: ${error.code}`);
      return;
    }
    throw error;
  }
  const sourcePath = path.join(declaredParent, filename);
  const workspace = createManagedCodexWorkspace({
    applicationStateRoot: path.join(root, 'KA Asset Batch'),
    fileSystem: {
      open: async (target, flags, mode) => {
        if (path.resolve(target) !== path.resolve(sourcePath)) return open(target, flags, mode);
        await rename(declaredParent, hiddenParent);
        let handle = null;
        try {
          await symlink(
            externalParent,
            declaredParent,
            process.platform === 'win32' ? 'junction' : 'dir'
          );
          handle = await open(target, flags, mode);
        } finally {
          await unlink(declaredParent).catch(async () => {
            await rm(declaredParent, { recursive: true, force: true });
          });
          await rename(hiddenParent, declaredParent);
        }
        return handle;
      }
    }
  });

  await assertBlocked(
    () => workspace.captureSourceFingerprint(sourcePath),
    'SOURCE_PATH_IDENTITY_MISMATCH',
    { scope: 'claim', state: 'integrity_blocked' }
  );
  assert.equal(await readFile(sourcePath, 'utf8'), 'declared-source-a');
  assert.equal(await readFile(path.join(externalParent, filename), 'utf8'), 'external-source-b');
});

test('source reparse points, invalid roles and unsafe extensions fail before dispatch', async (context) => {
  const root = await makeRoot(context);
  const sourcePath = path.join(root, 'source.png');
  await writeFile(sourcePath, 'bytes', 'utf8');
  const workspace = createManagedCodexWorkspace({
    applicationStateRoot: path.join(root, 'KA Asset Batch'),
    isReparsePoint: (_info, target) => path.resolve(target) === path.resolve(sourcePath)
  });
  await assertBlocked(
    () => workspace.copyInput({
      ...identity(), inputId: 'source', inputRole: 'source', fileExtension: 'png', sourcePath
    }),
    'UNSAFE_MANAGED_WORKSPACE_REPARSE_POINT'
  );
  await assertBlocked(
    () => workspace.copyInput({
      ...identity({ claimId: 'claim-role' }),
      inputId: 'source', inputRole: 'gallery', fileExtension: 'png', sourcePath
    }),
    'INVALID_MANAGED_INPUT_ROLE',
    { scope: 'claim', state: 'integrity_blocked' }
  );
  await assertBlocked(
    () => workspace.copyInput({
      ...identity({ claimId: 'claim-extension' }),
      inputId: 'source', inputRole: 'source', fileExtension: '../png', sourcePath
    }),
    'INVALID_MANAGED_INPUT_EXTENSION',
    { scope: 'claim', state: 'integrity_blocked' }
  );
});

test('cleanup keeps protected/referenced/recent evidence and removes only exact unreferenced 7-day diagnostics', async (context) => {
  const root = await makeRoot(context);
  const now = new Date('2026-08-28T00:00:00.000Z');
  const workspace = createManagedCodexWorkspace({
    applicationStateRoot: path.join(root, 'KA Asset Batch'),
    now: () => now
  });
  const protectedCandidate = retention({
    claimId: 'claim-protected',
    evidenceState: 'integrity_blocked',
    discardedAt: null
  });
  const recentCandidate = retention({
    claimId: 'claim-recent',
    discardedAt: new Date(now.getTime() - MANAGED_CODEX_RETENTION_MS + 1).toISOString()
  });
  const referencedCandidate = retention({ claimId: 'claim-referenced' });
  const eligibleCandidate = retention({
    claimId: 'claim-eligible',
    discardedAt: new Date(now.getTime() - MANAGED_CODEX_RETENTION_MS).toISOString()
  });
  for (const candidate of [
    protectedCandidate, recentCandidate, referencedCandidate, eligibleCandidate
  ]) {
    await workspace.prepareClaimStaging(candidate);
  }
  const retirementCalls = [];
  const result = await workspace.cleanupDiscardedDiagnostics({
    candidates: [protectedCandidate, recentCandidate, referencedCandidate, eligibleCandidate],
    retireIfUnreferenced: async (candidate) => {
      retirementCalls.push(candidate.claimId);
      return retirementAuthorization(
        candidate,
        candidate.claimId === 'claim-referenced' ? 'referenced' : 'retired_unreferenced'
      );
    }
  });

  assert.deepEqual(retirementCalls, ['claim-referenced', 'claim-eligible']);
  assert.deepEqual(result.removed, [{
    projectId: 'project-a',
    lane: 'generation',
    executionId: 'execution-aaaaaaaa',
    claimId: 'claim-eligible',
    retirementId: 'retirement-claim-eligible',
    retiredAt: '2026-08-28T00:00:00.000Z'
  }]);
  assert.deepEqual(result.skipped.map(({ claimId, reason }) => ({ claimId, reason })), [
    { claimId: 'claim-protected', reason: 'protected' },
    { claimId: 'claim-recent', reason: 'retention_period' },
    { claimId: 'claim-referenced', reason: 'referenced' }
  ]);
  await assert.rejects(
    () => lstat(workspace.stagingPathFor(eligibleCandidate).stagingPath),
    { code: 'ENOENT' }
  );
  await lstat(workspace.stagingPathFor(protectedCandidate).stagingPath);
});

test('retirement authorization time is checked against the post-transaction clock snapshot', async (context) => {
  const root = await makeRoot(context);
  const initialTime = Date.parse('2026-08-28T00:00:00.000Z');
  let clock = initialTime;
  const workspace = createManagedCodexWorkspace({
    applicationStateRoot: path.join(root, 'KA Asset Batch'),
    now: () => new Date(clock)
  });
  const candidate = retention({ claimId: 'claim-clock' });
  await workspace.prepareClaimStaging(candidate);
  const retiredAt = new Date(initialTime + 5).toISOString();
  const result = await workspace.cleanupDiscardedDiagnostics({
    candidates: [candidate],
    retireIfUnreferenced: async (current) => {
      clock = initialTime + 10;
      return retirementAuthorization(current, 'retired_unreferenced', { retiredAt });
    }
  });
  assert.equal(result.removed[0].retiredAt, retiredAt);
});

test('cleanup is exact, bounded and fails closed on ambiguous or forged retirement authority', async (context) => {
  const root = await makeRoot(context);
  const workspace = createManagedCodexWorkspace({
    applicationStateRoot: path.join(root, 'KA Asset Batch'),
    now: () => new Date('2026-08-28T00:00:00.000Z'),
    cleanupLimits: { maxEntries: 2, maxBytes: 1024, maxDepth: 4 }
  });
  const candidate = retention({ claimId: 'claim-bounded' });
  const prepared = await workspace.prepareClaimStaging(candidate);
  await writeFile(path.join(prepared.stagingPath, 'extra-a'), 'a', 'utf8');
  await writeFile(path.join(prepared.stagingPath, 'extra-b'), 'b', 'utf8');
  await assertBlocked(
    () => workspace.cleanupDiscardedDiagnostics({
      candidates: [candidate],
      retireIfUnreferenced: async (current) => retirementAuthorization(current)
    }),
    'MANAGED_CLEANUP_LIMIT_EXCEEDED'
  );
  await lstat(prepared.stagingPath);

  await assertBlocked(
    () => workspace.cleanupDiscardedDiagnostics({
      candidates: [{ ...candidate, claimId: 'claim-oracle' }],
      retireIfUnreferenced: async () => null
    }),
    'INVALID_MANAGED_RETIREMENT_AUTHORIZATION'
  );
  const forgedCandidate = { ...candidate, claimId: 'claim-forged' };
  await assertBlocked(
    () => workspace.cleanupDiscardedDiagnostics({
      candidates: [forgedCandidate],
      retireIfUnreferenced: async (current) => retirementAuthorization(current, undefined, {
        claimId: 'claim-someone-else'
      })
    }),
    'INVALID_MANAGED_RETIREMENT_AUTHORIZATION'
  );
});

test('a deterministic retirement-bound quarantine resumes after rename succeeds and the first rm fails', async (context) => {
  const root = await makeRoot(context);
  let failedQuarantineRemoval = false;
  const workspace = createManagedCodexWorkspace({
    applicationStateRoot: path.join(root, 'KA Asset Batch'),
    now: () => new Date('2026-08-28T00:00:00.000Z'),
    fileSystem: {
      rm: async (target, options) => {
        if (!failedQuarantineRemoval
          && options?.recursive === true
          && /^\.ka-cleanup-v1-[a-f0-9]{64}$/u.test(path.basename(target))) {
          failedQuarantineRemoval = true;
          const error = new Error('simulated transient cleanup sharing violation');
          error.code = 'EBUSY';
          throw error;
        }
        return rm(target, options);
      }
    }
  });
  const candidate = retention({ claimId: 'claim-resumable' });
  const prepared = await workspace.prepareClaimStaging(candidate);
  await writeFile(path.join(prepared.stagingPath, 'diagnostic.png'), 'diagnostic', 'utf8');
  const authorize = async (current) => retirementAuthorization(current);

  await assertBlocked(
    () => workspace.cleanupDiscardedDiagnostics({
      candidates: [candidate],
      retireIfUnreferenced: authorize
    }),
    'MANAGED_WORKSPACE_IO_FAILED'
  );
  await assert.rejects(() => lstat(prepared.stagingPath), { code: 'ENOENT' });
  const quarantinesAfterFailure = (await readdir(workspace.workspaceRoot)).filter(
    (entry) => /^\.ka-cleanup-v1-[a-f0-9]{64}$/u.test(entry)
  );
  assert.equal(quarantinesAfterFailure.length, 1);

  const recovered = await workspace.cleanupDiscardedDiagnostics({
    candidates: [candidate],
    retireIfUnreferenced: authorize
  });
  assert.equal(recovered.removed[0].retirementId, 'retirement-claim-resumable');
  assert.deepEqual(
    (await readdir(workspace.workspaceRoot)).filter(
      (entry) => /^\.ka-cleanup-v1-[a-f0-9]{64}$/u.test(entry)
    ),
    []
  );
});

test('the same retirementId with a different retiredAt cannot adopt an existing quarantine', async (context) => {
  const root = await makeRoot(context);
  let failedQuarantineRemoval = false;
  const workspace = createManagedCodexWorkspace({
    applicationStateRoot: path.join(root, 'KA Asset Batch'),
    now: () => new Date('2026-08-28T00:00:00.010Z'),
    fileSystem: {
      rm: async (target, options) => {
        if (!failedQuarantineRemoval
          && options?.recursive === true
          && /^\.ka-cleanup-v1-[a-f0-9]{64}$/u.test(path.basename(target))) {
          failedQuarantineRemoval = true;
          const error = new Error('simulated first cleanup failure');
          error.code = 'EBUSY';
          throw error;
        }
        return rm(target, options);
      }
    }
  });
  const candidate = retention({ claimId: 'claim-auth-tuple' });
  await workspace.prepareClaimStaging(candidate);
  const firstAuthorization = (current) => retirementAuthorization(
    current,
    'retired_unreferenced',
    { retiredAt: '2026-08-28T00:00:00.000Z' }
  );
  await assertBlocked(
    () => workspace.cleanupDiscardedDiagnostics({
      candidates: [candidate],
      retireIfUnreferenced: firstAuthorization
    }),
    'MANAGED_WORKSPACE_IO_FAILED'
  );
  const firstQuarantine = (await readdir(workspace.workspaceRoot)).find(
    (entry) => /^\.ka-cleanup-v1-[a-f0-9]{64}$/u.test(entry)
  );
  assert.equal(typeof firstQuarantine, 'string');

  const differentReceiptResult = await workspace.cleanupDiscardedDiagnostics({
    candidates: [candidate],
    retireIfUnreferenced: async (current) => retirementAuthorization(
      current,
      'retired_unreferenced',
      { retiredAt: '2026-08-28T00:00:00.005Z' }
    )
  });
  assert.equal(differentReceiptResult.removed.length, 0);
  assert.equal(differentReceiptResult.skipped[0].reason, 'missing');
  assert.equal(
    (await readdir(workspace.workspaceRoot)).includes(firstQuarantine),
    true
  );

  const recovered = await workspace.cleanupDiscardedDiagnostics({
    candidates: [candidate],
    retireIfUnreferenced: firstAuthorization
  });
  assert.equal(recovered.removed.length, 1);
});

test('cleanup blocks when the original target and its deterministic quarantine both exist', async (context) => {
  const root = await makeRoot(context);
  let failedQuarantineRemoval = false;
  const workspace = createManagedCodexWorkspace({
    applicationStateRoot: path.join(root, 'KA Asset Batch'),
    now: () => new Date('2026-08-28T00:00:00.000Z'),
    fileSystem: {
      rm: async (target, options) => {
        if (!failedQuarantineRemoval
          && options?.recursive === true
          && /^\.ka-cleanup-v1-[a-f0-9]{64}$/u.test(path.basename(target))) {
          failedQuarantineRemoval = true;
          const error = new Error('simulated first cleanup failure');
          error.code = 'EBUSY';
          throw error;
        }
        return rm(target, options);
      }
    }
  });
  const candidate = retention({ claimId: 'claim-double-presence' });
  const prepared = await workspace.prepareClaimStaging(candidate);
  const authorize = async (current) => retirementAuthorization(current);
  await assertBlocked(
    () => workspace.cleanupDiscardedDiagnostics({
      candidates: [candidate],
      retireIfUnreferenced: authorize
    }),
    'MANAGED_WORKSPACE_IO_FAILED'
  );
  await workspace.prepareClaimStaging(candidate);

  await assertBlocked(
    () => workspace.cleanupDiscardedDiagnostics({
      candidates: [candidate],
      retireIfUnreferenced: authorize
    }),
    'MANAGED_CLEANUP_QUARANTINE_CONFLICT'
  );
  await lstat(prepared.stagingPath);
  assert.equal(
    (await readdir(workspace.workspaceRoot)).some(
      (entry) => /^\.ka-cleanup-v1-[a-f0-9]{64}$/u.test(entry)
    ),
    true
  );
});

test('cleanup rechecks that the original target is absent after quarantine verification', async (context) => {
  const root = await makeRoot(context);
  let claimTarget = null;
  let movedToQuarantine = false;
  let rebuiltTarget = false;
  const workspace = createManagedCodexWorkspace({
    applicationStateRoot: path.join(root, 'KA Asset Batch'),
    now: () => new Date('2026-08-28T00:00:00.000Z'),
    fileSystem: {
      rename: async (source, target) => {
        await rename(source, target);
        if (claimTarget
          && path.resolve(source) === path.resolve(claimTarget)
          && /^\.ka-cleanup-v1-[a-f0-9]{64}$/u.test(path.basename(target))) {
          movedToQuarantine = true;
        }
      },
      lstat: async (target, options) => {
        if (movedToQuarantine
          && !rebuiltTarget
          && claimTarget
          && path.resolve(target) === path.resolve(claimTarget)) {
          rebuiltTarget = true;
          await mkdir(claimTarget, { recursive: true });
        }
        return lstat(target, options);
      }
    }
  });
  const candidate = retention({ claimId: 'claim-rebuilt-during-cleanup' });
  const prepared = await workspace.prepareClaimStaging(candidate);
  claimTarget = prepared.stagingPath;

  await assertBlocked(
    () => workspace.cleanupDiscardedDiagnostics({
      candidates: [candidate],
      retireIfUnreferenced: async (current) => retirementAuthorization(current)
    }),
    'MANAGED_CLEANUP_QUARANTINE_CONFLICT'
  );
  assert.equal(rebuiltTarget, true);
  await lstat(prepared.stagingPath);
  assert.equal(
    (await readdir(workspace.workspaceRoot)).some(
      (entry) => /^\.ka-cleanup-v1-[a-f0-9]{64}$/u.test(entry)
    ),
    true
  );
});

test('crash-recovery quarantine deletion fails closed when stable file identity becomes unavailable', async (context) => {
  const root = await makeRoot(context);
  let failedQuarantineRemoval = false;
  let poisonQuarantineIdentity = false;
  const zeroIdentity = (info) => new Proxy(info, {
    get(target, property) {
      if (property === 'dev' || property === 'ino') return 0n;
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  const workspace = createManagedCodexWorkspace({
    applicationStateRoot: path.join(root, 'KA Asset Batch'),
    now: () => new Date('2026-08-28T00:00:00.000Z'),
    fileSystem: {
      rm: async (target, options) => {
        if (!failedQuarantineRemoval
          && options?.recursive === true
          && /^\.ka-cleanup-v1-[a-f0-9]{64}$/u.test(path.basename(target))) {
          failedQuarantineRemoval = true;
          const error = new Error('simulated first cleanup failure');
          error.code = 'EBUSY';
          throw error;
        }
        return rm(target, options);
      },
      lstat: async (target, options) => {
        const info = await lstat(target, options);
        return poisonQuarantineIdentity
          && /^\.ka-cleanup-v1-[a-f0-9]{64}$/u.test(path.basename(target))
          ? zeroIdentity(info)
          : info;
      }
    }
  });
  const candidate = retention({ claimId: 'claim-identity-poison' });
  await workspace.prepareClaimStaging(candidate);
  const authorize = async (current) => retirementAuthorization(current);
  await assertBlocked(
    () => workspace.cleanupDiscardedDiagnostics({
      candidates: [candidate],
      retireIfUnreferenced: authorize
    }),
    'MANAGED_WORKSPACE_IO_FAILED'
  );
  poisonQuarantineIdentity = true;

  await assertBlocked(
    () => workspace.cleanupDiscardedDiagnostics({
      candidates: [candidate],
      retireIfUnreferenced: authorize
    }),
    'MANAGED_FILE_IDENTITY_UNAVAILABLE'
  );
  assert.equal(
    (await readdir(workspace.workspaceRoot)).some(
      (entry) => /^\.ka-cleanup-v1-[a-f0-9]{64}$/u.test(entry)
    ),
    true
  );
});

test('cleanup rejects a project ancestor junction and never recursively deletes its external target', async (context) => {
  const root = await makeRoot(context);
  const workspace = createManagedCodexWorkspace({
    applicationStateRoot: path.join(root, 'KA Asset Batch'),
    now: () => new Date('2026-08-28T00:00:00.000Z')
  });
  const candidate = retention({ claimId: 'claim-junction' });
  const prepared = await workspace.prepareClaimStaging(candidate);
  await writeFile(path.join(prepared.stagingPath, 'protected-evidence.png'), 'evidence', 'utf8');
  const projectPath = path.join(workspace.workspaceRoot, 'projects', candidate.projectId);
  const externalProjectPath = path.join(root, 'external-project-a');
  await rename(projectPath, externalProjectPath);
  try {
    await symlink(
      externalProjectPath,
      projectPath,
      process.platform === 'win32' ? 'junction' : 'dir'
    );
  } catch (error) {
    await rename(externalProjectPath, projectPath).catch(() => {});
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error?.code)) {
      context.skip(`junction creation is unavailable: ${error.code}`);
      return;
    }
    throw error;
  }

  await assertBlocked(
    () => workspace.cleanupDiscardedDiagnostics({
      candidates: [candidate],
      retireIfUnreferenced: async (current) => retirementAuthorization(current)
    }),
    'UNSAFE_MANAGED_WORKSPACE_REPARSE_POINT'
  );
  assert.equal(
    await readFile(path.join(
      externalProjectPath,
      candidate.lane,
      candidate.executionId,
      candidate.claimId,
      'protected-evidence.png'
    ), 'utf8'),
    'evidence'
  );
});

test('cleanup validates the immutable claim marker before deleting a directory moved from another claim', async (context) => {
  const root = await makeRoot(context);
  const workspace = createManagedCodexWorkspace({
    applicationStateRoot: path.join(root, 'KA Asset Batch'),
    now: () => new Date('2026-08-28T00:00:00.000Z')
  });
  const candidateA = retention({ claimId: 'claim-a-marker' });
  const candidateB = retention({ claimId: 'claim-b-marker' });
  const [preparedA, preparedB] = await Promise.all([
    workspace.prepareClaimStaging(candidateA),
    workspace.prepareClaimStaging(candidateB)
  ]);
  await writeFile(path.join(preparedB.stagingPath, 'b-evidence.png'), 'claim-b-evidence', 'utf8');
  const savedA = `${preparedA.stagingPath}-saved`;
  await rename(preparedA.stagingPath, savedA);
  await rename(preparedB.stagingPath, preparedA.stagingPath);

  await assertBlocked(
    () => workspace.cleanupDiscardedDiagnostics({
      candidates: [candidateA],
      retireIfUnreferenced: async (current) => retirementAuthorization(current)
    }),
    'MANAGED_CLAIM_IDENTITY_MISMATCH'
  );
  assert.equal(
    await readFile(path.join(preparedA.stagingPath, 'b-evidence.png'), 'utf8'),
    'claim-b-evidence'
  );
  const marker = JSON.parse(await readFile(
    path.join(preparedA.stagingPath, '.ka-claim-staging.v1.json'),
    'utf8'
  ));
  assert.equal(marker.claimId, 'claim-b-marker');
});

test('thread titles are warning-first, bounded, control-safe and expose a collision extension seam', () => {
  const collisions = [];
  const short = resolveShortManagedProjectId({
    projectId: 'f99d-abcd-1234',
    isCollision: (candidate) => {
      collisions.push(candidate);
      return candidate === 'f99d';
    }
  });
  assert.equal(short, 'f99da');
  assert.deepEqual(collisions, ['f99d', 'f99da']);
  assert.equal(resolveShortManagedProjectId({ projectId: 'abc' }), 'abc');

  const running = buildManagedThreadTitle({
    projectName: `三国\n第七季${'项'.repeat(40)}`,
    projectId: 'f99d-abcd-1234',
    lane: 'generation',
    assetLabel: `PRP-006\u0000-S07${'资'.repeat(40)}`
  });
  const terminal = buildManagedThreadTitle({
    projectName: '三国第七季',
    projectId: 'f99d-abcd-1234',
    lane: 'gallery-revision',
    assetLabel: 'CHR-002',
    state: 'blocked'
  });
  const sameNameOtherProject = buildManagedThreadTitle({
    projectName: '三国第七季',
    projectId: 'a31c-abcd-1234',
    lane: 'gallery-derivation',
    assetLabel: '外部资产008'
  });
  assert.match(running, /^【请勿操作】/u);
  assert.match(running, /\[f99d\]｜普通出图｜/u);
  assert.equal(/[\u0000-\u001f\u007f]/u.test(running), false);
  assert.equal(Array.from(running).length <= 120, true);
  assert.match(terminal, /^【待处理】.*｜图库返修｜CHR-002｜落库证据冲突$/u);
  assert.match(sameNameOtherProject, /\[a31c\]｜三视图衍生｜外部资产008｜运行中$/u);
  assert.notEqual(running.match(/\[([^\]]+)\]/u)[1], sameNameOtherProject.match(/\[([^\]]+)\]/u)[1]);
});

test('warning text prefixes the same business turn exactly once and enforces its limit', () => {
  const input = buildManagedWarningPrefixedInput('请生成资产。');
  assert.equal(input, `${MANAGED_CODEX_WARNING_PREFIX}\n\n请生成资产。`);
  assert.equal(input.match(/此任务由 KA Asset Batch Tool 自动管理。/gu).length, 1);
  assert.throws(
    () => buildManagedWarningPrefixedInput('x'.repeat(1_000_000)),
    { code: 'MANAGED_TURN_INPUT_TOO_LONG' }
  );
});
