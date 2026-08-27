import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createCodexChildEnvironment,
  decodeRuntimeCandidateManifest,
  probeCodexExecutableVersion,
  verifyRuntimeCandidateManifest
} from '../src/server/codex-app-server/runtime-candidates.mjs';
import { createRuntimeGenerationStore } from '../src/server/codex-app-server/runtime-generation-store.mjs';

const digest = (value) => createHash('sha256').update(value).digest('hex');
const base64 = (value) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64');

const candidate = ({ runtimeRoot, directory = null, source, running, version, content }) => ({
  path: directory === null
    ? path.join(runtimeRoot, 'codex.exe')
    : path.join(runtimeRoot, directory, 'codex.exe'),
  source,
  running,
  version,
  sha256: digest(content)
});

test('Desktop candidate manifest is strict, root-derived and fully reverified before sorting', async (context) => {
  const localAppData = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ka-appserver-candidates-')));
  context.after(() => rm(localAppData, { recursive: true, force: true }));
  const runtimeRoot = path.join(localAppData, 'OpenAI', 'Codex', 'bin');
  const codexHome = path.join(localAppData, 'codex-home');
  await mkdir(path.join(runtimeRoot, '1111111111111111'), { recursive: true });
  await mkdir(path.join(runtimeRoot, '2222222222222222'), { recursive: true });
  await mkdir(codexHome, { recursive: true });
  const runningContent = Buffer.from('running-cli');
  const hashContent = Buffer.from('hash-cli');
  const topContent = Buffer.from('legacy-cli');
  await writeFile(path.join(runtimeRoot, '1111111111111111', 'codex.exe'), runningContent);
  await writeFile(path.join(runtimeRoot, '2222222222222222', 'codex.exe'), hashContent);
  await writeFile(path.join(runtimeRoot, 'codex.exe'), topContent);

  const input = {
    version: 1,
    allowedRoot: runtimeRoot,
    codexHome,
    candidates: [
      candidate({
        runtimeRoot, directory: '2222222222222222', source: 'hash-directory', running: false,
        version: '0.151.0-alpha.1', content: hashContent
      }),
      candidate({
        runtimeRoot, directory: null, source: 'top-level', running: false,
        version: '0.130.0-alpha.5', content: topContent
      }),
      candidate({
        runtimeRoot, directory: '1111111111111111', source: 'running-desktop', running: true,
        version: '0.150.0-alpha.8', content: runningContent
      })
    ]
  };
  const environment = { LOCALAPPDATA: localAppData };
  const decoded = decodeRuntimeCandidateManifest(base64(input), { environment });
  const versionCalls = [];
  const verified = await verifyRuntimeCandidateManifest(decoded, {
    environment,
    probeVersionImpl: async (entry, options) => {
      versionCalls.push(entry.path);
      assert.equal(options.realCodexHome, await realpath(codexHome));
      assert.equal(Object.hasOwn(options, 'codexHome'), false);
      return entry.version;
    }
  });
  assert.deepEqual(verified.candidates.map(({ source, version }) => [source, version]), [
    ['running-desktop', '0.150.0-alpha.8'],
    ['hash-directory', '0.151.0-alpha.1'],
    ['top-level', '0.130.0-alpha.5']
  ]);
  assert.equal(versionCalls.length, 3);

  const badSha = structuredClone(input);
  badSha.candidates[0].sha256 = badSha.candidates[0].sha256.toUpperCase();
  assert.throws(
    () => decodeRuntimeCandidateManifest(base64(badSha), { environment }),
    { code: 'RUNTIME_CANDIDATE_VALUE_INVALID' }
  );
  assert.throws(
    () => decodeRuntimeCandidateManifest(base64({ ...input, unexpected: true }), { environment }),
    { code: 'RUNTIME_MANIFEST_SHAPE_INVALID' }
  );
  assert.throws(
    () => decodeRuntimeCandidateManifest(base64({ ...input, allowedRoot: path.join(localAppData, 'elsewhere') }), {
      environment
    }),
    { code: 'RUNTIME_MANIFEST_ROOT_MISMATCH' }
  );
  assert.throws(
    () => decodeRuntimeCandidateManifest('not base64', { environment }),
    { code: 'RUNTIME_MANIFEST_INVALID_BASE64' }
  );
  const empty = decodeRuntimeCandidateManifest(base64({ ...input, candidates: [] }), { environment });
  assert.deepEqual(empty.candidates, []);

  const missingLocalAppData = path.join(localAppData, 'not-installed');
  const missingRoot = path.join(missingLocalAppData, 'OpenAI', 'Codex', 'bin');
  const verifiedEmpty = await verifyRuntimeCandidateManifest(
    decodeRuntimeCandidateManifest(base64({
      version: 1,
      allowedRoot: missingRoot,
      codexHome: path.join(missingLocalAppData, 'profile', '.codex'),
      candidates: []
    }), { environment: { LOCALAPPDATA: missingLocalAppData } }),
    { environment: { LOCALAPPDATA: missingLocalAppData } }
  );
  assert.deepEqual(verifiedEmpty.candidates, []);
  assert.equal(verifiedEmpty.allowedRoot, path.resolve(missingRoot));
});

test('version probe accepts one exact codex-cli line across bounded stdout and stderr only', async () => {
  const entry = { path: 'C:\\runtime\\codex.exe' };
  const calls = [];
  const removedHomes = [];
  const realCodexHome = path.resolve('private-real-codex-home');
  const probeHome = path.resolve('isolated-version-probe-home');
  const version = await probeCodexExecutableVersion(entry, {
    realCodexHome,
    environment: { PATH: 'C:\\Windows', CODEX_HOME: realCodexHome },
    createProbeHomeImpl: async () => probeHome,
    removeProbeHomeImpl: async (target) => removedHomes.push(target),
    execFileImpl: async (...args) => {
      calls.push(args);
      return { stdout: 'codex-cli 0.150.0-alpha.8\n', stderr: 'WARNING: harmless diagnostic\n' };
    }
  });
  assert.equal(version, '0.150.0-alpha.8');
  assert.deepEqual(calls[0][1], ['--version']);
  assert.equal(calls[0][2].shell, false);
  assert.equal(calls[0][2].maxBuffer, 4096);
  assert.equal(calls[0][2].env.CODEX_HOME, probeHome);
  assert.notEqual(calls[0][2].env.CODEX_HOME, realCodexHome);
  assert.deepEqual(removedHomes, [probeHome]);
  await assert.rejects(
    probeCodexExecutableVersion(entry, {
      realCodexHome,
      createProbeHomeImpl: async () => path.resolve('isolated-version-probe-home-2'),
      removeProbeHomeImpl: async () => {},
      execFileImpl: async () => ({
        stdout: 'codex-cli 0.150.0\n',
        stderr: 'codex-cli 0.150.0\n'
      })
    }),
    { code: 'RUNTIME_CANDIDATE_VERSION_UNREADABLE' }
  );
  await assert.rejects(
    probeCodexExecutableVersion(entry, {
      realCodexHome,
      createProbeHomeImpl: async () => path.resolve('isolated-version-probe-home-3'),
      removeProbeHomeImpl: async () => {},
      execFileImpl: async () => ({ stdout: 'version 0.150.0\n', stderr: '' })
    }),
    { code: 'RUNTIME_CANDIDATE_VERSION_UNREADABLE' }
  );
});

test('version probes use unique temporary homes and clean them after success and failure', async (context) => {
  const fixtureRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ka-version-probe-isolation-')));
  context.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  const realCodexHome = path.join(fixtureRoot, 'real-codex-home');
  const probeRoot = path.join(fixtureRoot, 'probe-homes');
  await mkdir(realCodexHome, { recursive: true });
  await mkdir(probeRoot, { recursive: true });

  const observedHomes = [];
  const removedHomes = [];
  const createProbeHomeImpl = () => mkdtemp(path.join(probeRoot, 'probe-'));
  const removeProbeHomeImpl = async (target) => {
    removedHomes.push(target);
    await rm(target, { recursive: true, force: true });
  };
  const execute = (execFileImpl) => probeCodexExecutableVersion(
    { path: path.join(fixtureRoot, 'codex.exe') },
    {
      realCodexHome,
      environment: {
        PATH: process.env.PATH ?? '',
        CODEX_HOME: realCodexHome,
        OPENAI_API_KEY: 'must-not-pass'
      },
      createProbeHomeImpl,
      removeProbeHomeImpl,
      execFileImpl: async (...args) => {
        observedHomes.push(args[2].env.CODEX_HOME);
        return execFileImpl(...args);
      }
    }
  );

  await Promise.all([
    execute(async () => ({ stdout: 'codex-cli 0.150.0\n', stderr: '' })),
    execute(async () => ({ stdout: '', stderr: 'codex-cli 0.151.0-alpha.1\n' }))
  ]);
  await assert.rejects(
    execute(async () => {
      throw new Error('probe failed');
    }),
    /probe failed/u
  );

  assert.equal(observedHomes.length, 3);
  assert.equal(new Set(observedHomes).size, 3);
  for (const home of observedHomes) {
    assert.notEqual(home, realCodexHome);
    assert.equal(home.startsWith(`${probeRoot}${path.sep}`), true);
    await assert.rejects(lstat(home), { code: 'ENOENT' });
  }
  assert.deepEqual(new Set(removedHomes), new Set(observedHomes));
});

test('aborting a running version probe kills the call and removes its isolated home', async (context) => {
  const fixtureRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ka-version-probe-abort-')));
  context.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  const controller = new AbortController();
  const entered = Promise.withResolvers();
  let observedHome = null;
  const probing = probeCodexExecutableVersion(
    { path: path.join(fixtureRoot, 'codex.exe') },
    {
      realCodexHome: path.join(fixtureRoot, 'real-home'),
      signal: controller.signal,
      createProbeHomeImpl: () => mkdtemp(path.join(fixtureRoot, 'probe-')),
      removeProbeHomeImpl: (target) => rm(target, { recursive: true, force: true }),
      execFileImpl: async (_executable, _argumentsList, options) => {
        observedHome = options.env.CODEX_HOME;
        entered.resolve();
        await new Promise((resolve, reject) => {
          if (options.signal.aborted) reject(options.signal.reason);
          else options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
        });
        return { stdout: '', stderr: '' };
      }
    }
  );
  await entered.promise;
  controller.abort(new Error('manager closed'));
  await assert.rejects(probing, /manager closed/u);
  assert.ok(observedHome);
  await assert.rejects(lstat(observedHome), { code: 'ENOENT' });
});

test('aborting during async probe-home cleanup cannot return an accepted version', async () => {
  const controller = new AbortController();
  const cleanupEntered = Promise.withResolvers();
  const releaseCleanup = Promise.withResolvers();
  const probeHome = path.resolve('cleanup-race-probe-home');
  const probing = probeCodexExecutableVersion(
    { path: path.resolve('codex.exe') },
    {
      realCodexHome: path.resolve('cleanup-race-real-home'),
      signal: controller.signal,
      createProbeHomeImpl: async () => probeHome,
      removeProbeHomeImpl: async () => {
        cleanupEntered.resolve();
        await releaseCleanup.promise;
      },
      execFileImpl: async () => ({ stdout: 'codex-cli 0.150.0\n', stderr: '' })
    }
  );
  await cleanupEntered.promise;
  controller.abort(new Error('closed during cleanup'));
  releaseCleanup.resolve();
  await assert.rejects(probing, /closed during cleanup/u);
});

test('a probe-home collision fails closed without deleting the real Codex home', async () => {
  const realCodexHome = path.resolve('real-home-must-not-be-removed');
  let removalCalled = false;
  await assert.rejects(
    probeCodexExecutableVersion(
      { path: path.resolve('codex.exe') },
      {
        realCodexHome,
        createProbeHomeImpl: async () => realCodexHome,
        removeProbeHomeImpl: async () => { removalCalled = true; },
        execFileImpl: async () => ({ stdout: 'codex-cli 0.150.0\n', stderr: '' })
      }
    ),
    { code: 'RUNTIME_VERSION_PROBE_HOME_COLLISION' }
  );
  assert.equal(removalCalled, false);
});

test('candidate SHA mismatch is isolated and the child environment omits desktop and Node secrets', async (context) => {
  const localAppData = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ka-appserver-candidates-')));
  context.after(() => rm(localAppData, { recursive: true, force: true }));
  const runtimeRoot = path.join(localAppData, 'OpenAI', 'Codex', 'bin');
  const codexHome = path.join(localAppData, 'codex-home');
  const directory = 'aaaaaaaaaaaaaaaa';
  await mkdir(path.join(runtimeRoot, directory), { recursive: true });
  await mkdir(codexHome, { recursive: true });
  const target = path.join(runtimeRoot, directory, 'codex.exe');
  await writeFile(target, 'changed-after-discovery');
  const manifest = decodeRuntimeCandidateManifest(base64({
    version: 1,
    allowedRoot: runtimeRoot,
    codexHome,
    candidates: [{
      path: target,
      source: 'hash-directory',
      running: false,
      version: '0.150.0',
      sha256: digest('original-content')
    }]
  }), { environment: { LOCALAPPDATA: localAppData } });
  const verified = await verifyRuntimeCandidateManifest(manifest, {
    environment: { LOCALAPPDATA: localAppData },
    probeVersionImpl: async () => '0.150.0'
  });
  assert.equal(verified.candidates.length, 0);
  assert.deepEqual(verified.rejected, [{
    source: 'hash-directory',
    version: '0.150.0',
    code: 'RUNTIME_CANDIDATE_SHA_MISMATCH'
  }]);

  const childEnvironment = createCodexChildEnvironment({
    LOCALAPPDATA: localAppData,
    USERPROFILE: 'C:\\Users\\tester',
    PATH: 'C:\\Windows',
    NODE_PATH: 'must-not-pass',
    KA_DESKTOP_TOKEN: 'must-not-pass',
    KA_DESKTOP_NATIVE_TOKEN: 'must-not-pass',
    OPENAI_API_KEY: 'must-not-pass',
    CUSTOM_SECRET: 'must-not-pass'
  }, codexHome);
  assert.equal(childEnvironment.CODEX_HOME, codexHome);
  assert.equal(childEnvironment.PATH, 'C:\\Windows');
  for (const key of ['NODE_PATH', 'KA_DESKTOP_TOKEN', 'KA_DESKTOP_NATIVE_TOKEN', 'OPENAI_API_KEY', 'CUSTOM_SECRET']) {
    assert.equal(Object.hasOwn(childEnvironment, key), false);
  }
});

test('runtime generation is stable for one identity and persisted without paths or account data', async (context) => {
  const softwareRoot = await mkdtemp(path.join(os.tmpdir(), 'ka-appserver-generation-'));
  context.after(() => rm(softwareRoot, { recursive: true, force: true }));
  let randomValue = 1;
  const randomBytesImpl = () => Buffer.alloc(16, randomValue++);
  const identity = {
    cliSha256: 'a'.repeat(64),
    codexHome: path.join(softwareRoot, 'private-codex-home'),
    account: { type: 'chatgpt', email: 'private@example.com', planType: 'pro' },
    capabilities: { imageGeneration: true, namespaceTools: true, webSearch: true }
  };
  const firstStore = createRuntimeGenerationStore({ softwareRoot, randomBytesImpl });
  const [first, concurrent] = await Promise.all([
    firstStore.resolve(identity),
    firstStore.resolve(identity)
  ]);
  assert.equal(first, '01'.repeat(16));
  assert.equal(concurrent, first);

  const secondStore = createRuntimeGenerationStore({ softwareRoot, randomBytesImpl });
  assert.equal(await secondStore.resolve(identity), first);
  const changed = await secondStore.resolve({
    ...identity,
    account: { ...identity.account, planType: 'team' }
  });
  assert.equal(changed, '02'.repeat(16));
  const persistedText = await readFile(secondStore.target, 'utf8');
  const persisted = JSON.parse(persistedText);
  assert.deepEqual(Object.keys(persisted).sort(), [
    'identityFingerprint', 'runtimeGeneration', 'version'
  ]);
  assert.equal(persistedText.includes('private@example.com'), false);
  assert.equal(persistedText.includes('private-codex-home'), false);
  assert.equal(persistedText.includes(identity.cliSha256), false);
});
