import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { Codex } from '@openai/codex-sdk';
import { resolveBundledCodexRuntime } from '../../src/server/codex-local-runtime.mjs';
import { localProvider, isolatedEnvironment, spawnAppServer, waitUntil } from './probe-support.mjs';

const root = resolve(process.argv[2] ?? `.local/background-probe-${Date.now()}`);
const bundled = resolveBundledCodexRuntime();
const executable = process.argv[3] ?? bundled.executablePath;
const report = { root, cases: [], realModelCalls: 0, runtime: {}, passed: false };
const provider = await localProvider();
const servers = new Set();
const outputSchema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false };
await mkdir(root, { recursive: true });
const env = await isolatedEnvironment(join(root, 'owner'), provider.url);
const otherEnv = await isolatedEnvironment(join(root, 'other-client'), provider.url);
const start = async (environment = env) => {
  const server = spawnAppServer(executable, environment);
  servers.add(server);
  await server.initialize();
  return server;
};
const list = async (server) => server.request('thread/list', {
  limit: 100, sourceKinds: ['cli', 'vscode', 'exec', 'appServer', 'unknown'], archived: false
});
const run = async (server, { ephemeral = false, hold = false, threadSource } = {}) => {
  const { thread } = await server.request('thread/start', { cwd: env.cwd, ephemeral,
    ...(threadSource ? { threadSource } : {}) });
  const { turn } = await server.request('turn/start', { threadId: thread.id,
    input: [{ type: 'text', text: hold ? 'HOLD_LOCAL_PROBE' : 'Return the fixed local verification object.' }], outputSchema });
  if (hold) return { thread, turn };
  const terminal = await waitUntil(() => server.events.find((event) => event.method === 'turn/completed'
    && event.params.threadId === thread.id && event.params.turn.id === turn.id), 'local turn completion');
  assert.equal(terminal.params.turn.status, 'completed', JSON.stringify(terminal));
  const message = server.events.findLast((event) => event.method === 'item/completed'
    && event.params.threadId === thread.id && event.params.item?.type === 'agentMessage');
  assert.deepEqual(JSON.parse(message.params.item.text), { ok: true });
  return { thread, turn, output: message.params.item.text };
};

try {
  report.runtime.appServer = execFileSync(executable, ['--version'], { env: env.env, windowsHide: true, encoding: 'utf8' }).trim();
  report.runtime.sdkCli = bundled.version;
  console.log(JSON.stringify({ stage: 'runtime', ...report.runtime }));
  let owner = await start();
  const persistent = await run(owner);
  assert.ok((await list(owner)).data.some((item) => item.id === persistent.thread.id));
  const persistentInDefaultList = (await owner.request('thread/list', { limit: 100 }))
    .data.some((item) => item.id === persistent.thread.id);
  assert.equal(persistentInDefaultList, true);
  report.cases.push({ name: 'persistent-local-result', ok: true, threadId: persistent.thread.id, turnId: persistent.turn.id,
    source: persistent.thread.source, inDefaultList: persistentInDefaultList, output: persistent.output });
  console.log('PASS persistent-local-result');

  const tagged = await run(owner, { threadSource: 'ka-background-probe' });
  const taggedInDefaultList = (await owner.request('thread/list', { limit: 100 }))
    .data.some((item) => item.id === tagged.thread.id);
  assert.equal(taggedInDefaultList, true, 'An analytics source tag is not a visibility switch');
  report.cases.push({ name: 'source-tag-does-not-hide-app-server-thread', ok: true,
    source: tagged.thread.source, threadSource: tagged.thread.threadSource, inDefaultList: taggedInDefaultList });
  console.log('PASS source-tag-does-not-hide-app-server-thread');

  const ephemeral = await run(owner, { ephemeral: true });
  assert.equal(ephemeral.thread.ephemeral, true);
  assert.ok(!(await list(owner)).data.some((item) => item.id === ephemeral.thread.id));
  const durable = { threadId: persistent.thread.id, turnId: persistent.turn.id, status: 'awaiting-business-save' };
  await writeFile(join(root, 'durable-attempt.json'), JSON.stringify(durable, null, 2));
  const callsBeforeRestart = provider.requests.length;
  await owner.stop();
  owner = await start();
  const recovered = await owner.request('thread/read', { threadId: durable.threadId, includeTurns: true });
  const recoveredTurn = recovered.thread.turns.find((turn) => turn.id === durable.turnId);
  assert.equal(recoveredTurn.status, 'completed');
  assert.ok(recoveredTurn.items.some((item) => item.type === 'agentMessage' && JSON.parse(item.text).ok === true));
  assert.equal(provider.requests.length, callsBeforeRestart);
  await writeFile(join(root, 'business-result.json'), JSON.stringify({ ...durable, status: 'completed', output: { ok: true } }, null, 2));
  report.cases.push({ name: 'durable-recovery-after-process-exit', ok: true, extraProviderCalls: 0 });
  console.log('PASS durable-recovery-after-process-exit');
  let ephemeralError = null;
  try { await owner.request('thread/read', { threadId: ephemeral.thread.id, includeTurns: true }); }
  catch (error) { ephemeralError = error.message; }
  assert.ok(ephemeralError, 'Ephemeral should not be recoverable after process exit');
  report.cases.push({ name: 'ephemeral-loses-session-recovery', ok: true, error: ephemeralError });
  console.log('PASS ephemeral-loses-session-recovery');

  const sdk = new Codex({ codexPathOverride: bundled.executablePath, env: env.env });
  const sdkThread = sdk.startThread({ workingDirectory: env.cwd, skipGitRepoCheck: true,
    model: 'local-probe', sandboxMode: 'read-only', approvalPolicy: 'never', networkAccessEnabled: false, webSearchMode: 'disabled' });
  const sdkResult = await sdkThread.run('Return the fixed local verification object.', { outputSchema });
  assert.deepEqual(JSON.parse(sdkResult.finalResponse), { ok: true });
  const sdkRead = await owner.request('thread/read', { threadId: sdkThread.id, includeTurns: true });
  const defaultList = await owner.request('thread/list', { limit: 100 });
  report.cases.push({ name: 'sdk-persists-source-and-result', ok: true, source: sdkRead.thread.source,
    inDefaultList: defaultList.data.some((item) => item.id === sdkThread.id),
    inAllSourceList: (await list(owner)).data.some((item) => item.id === sdkThread.id) });
  console.log('PASS sdk-persists-source-and-result');

  const isolatedViewer = await start(otherEnv);
  const otherThreads = await list(isolatedViewer);
  assert.ok(!otherThreads.data.some((item) => [persistent.thread.id, sdkThread.id].includes(item.id)));
  await assert.rejects(isolatedViewer.request('thread/read', { threadId: persistent.thread.id, includeTurns: true }));
  report.cases.push({ name: 'separate-home-cannot-list-or-read-task', ok: true });
  console.log('PASS separate-home-cannot-list-or-read-task');

  const beforeHold = provider.requests.length;
  const interrupted = await run(owner, { hold: true });
  await waitUntil(() => provider.requests.length > beforeHold, 'held local request');
  await owner.request('turn/interrupt', { threadId: interrupted.thread.id, turnId: interrupted.turn.id });
  await waitUntil(() => owner.events.some((event) => event.method === 'turn/completed'
    && event.params.threadId === interrupted.thread.id && event.params.turn.status === 'interrupted'), 'exact cancellation');
  await owner.stop();
  owner = await start();
  const interruptedRead = await owner.request('thread/read', { threadId: interrupted.thread.id, includeTurns: true });
  assert.equal(interruptedRead.thread.turns.find((turn) => turn.id === interrupted.turn.id).status, 'interrupted');
  report.cases.push({ name: 'cancel-status-survives-restart', ok: true });
  console.log('PASS cancel-status-survives-restart');

  const beforeCrash = provider.requests.length;
  const crashed = await run(owner, { hold: true });
  await waitUntil(() => provider.requests.length > beforeCrash, 'request active before forced process exit');
  await owner.stop();
  owner = await start();
  const crashRead = await owner.request('thread/read', { threadId: crashed.thread.id, includeTurns: true });
  const crashTurn = crashRead.thread.turns.find((turn) => turn.id === crashed.turn.id);
  assert.ok(crashTurn, 'The exact interrupted attempt must remain identifiable');
  assert.notEqual(crashTurn.status, 'completed', 'A killed unfinished attempt is not a successful result');
  assert.equal(provider.requests.length, beforeCrash + 1, 'Reading recovery state must not silently rerun the model');
  report.cases.push({ name: 'inflight-crash-keeps-exact-unfinished-attempt', ok: true,
    statusAfterRestart: crashTurn.status, extraProviderCalls: 0 });
  console.log('PASS inflight-crash-keeps-exact-unfinished-attempt');
  report.passed = true;
} catch (error) {
  report.error = { message: error.message, stack: error.stack };
  console.error(error);
  process.exitCode = 1;
} finally {
  for (const server of servers) await server.stop();
  await provider.close();
  report.localProviderRequests = provider.requests;
  report.diagnostics = [...servers].flatMap((server) => server.diagnostics).join('').slice(-12_000);
  await writeFile(join(root, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, cases: report.cases.length, report: join(root, 'report.json') }));
}
