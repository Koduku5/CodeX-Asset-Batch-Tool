import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Codex } from '@openai/codex-sdk';
import { createCodexSdkOptions } from '../../src/server/codex-sdk-options.mjs';
import { resolveBundledCodexRuntime } from '../../src/server/codex-local-runtime.mjs';
import { localProvider, isolatedEnvironment, spawnAppServer, waitUntil } from './probe-support.mjs';

// Real SDK and bundled CLI, isolated from user credentials and real providers.
const root = resolve(process.argv[2]);
const runtime = resolveBundledCodexRuntime();
const sdkPackage = JSON.parse(await readFile(new URL('../../node_modules/@openai/codex-sdk/package.json', import.meta.url)));
const provider = await localProvider();
const environment = await isolatedEnvironment(join(root, 'isolated'), provider.url);
const sdk = new Codex(createCodexSdkOptions({ runtime, environment: environment.env }));
const options = { workingDirectory: environment.cwd, skipGitRepoCheck: true,
  sandboxMode: 'read-only', approvalPolicy: 'never' };
const outputSchema = { type: 'object', properties: { ok: { type: 'boolean' } },
  required: ['ok'], additionalProperties: false };
const report = { sdk: sdkPackage.version, bundledCli: runtime.version, realModelCalls: 0, cases: [] };
let server;
const readStream = async (stream) => {
  const events = [];
  for await (const event of stream.events) events.push(event);
  return events;
};
try {
  assert.equal(sdkPackage.version, runtime.version, 'SDK and bundled CLI must have the same pinned version');
  const thread = sdk.startThread(options);
  const events = await readStream(await thread.runStreamed('本机结构化输出验证。', { outputSchema }));
  assert.ok(events.some((event) => event.type === 'thread.started' && event.thread_id === thread.id));
  assert.ok(events.some((event) => event.type === 'turn.completed'));
  assert.deepEqual(JSON.parse(events.find((event) => event.type === 'item.completed'
    && event.item.type === 'agent_message').item.text), { ok: true });
  report.cases.push({ name: 'streamed-structured-output', passed: true });

  const resumed = sdk.resumeThread(thread.id, options);
  const resumedResult = await resumed.run('继续同一个本机测试会话。', { outputSchema });
  assert.equal(resumed.id, thread.id);
  assert.deepEqual(JSON.parse(resumedResult.finalResponse), { ok: true });
  assert.equal(provider.requests.length, 2);
  report.cases.push({ name: 'resume-existing-thread', passed: true });

  const controller = new AbortController();
  const cancelled = sdk.startThread(options);
  const stream = await cancelled.runStreamed('HOLD_LOCAL_PROBE', { outputSchema, signal: controller.signal });
  const rejection = assert.rejects(readStream(stream), /abort/iu);
  await waitUntil(() => provider.requests.length === 3, 'cancel fixture request');
  controller.abort();
  await rejection;
  report.cases.push({ name: 'abort-inflight-sdk-call', passed: true });

  server = spawnAppServer(runtime.executablePath, environment);
  await server.initialize();
  const beforeRead = provider.requests.length;
  const complete = await server.request('thread/read', { threadId: thread.id, includeTurns: true });
  assert.equal(complete.thread.turns.length, 2);
  assert.ok(complete.thread.turns.every((turn) => turn.status === 'completed'));
  const interrupted = await server.request('thread/read', { threadId: cancelled.id, includeTurns: true });
  assert.equal(interrupted.thread.turns.at(-1).status, 'interrupted');
  assert.equal(provider.requests.length, beforeRead, 'status recovery must not rerun the model');
  report.cases.push({ name: 'recover-completed-and-cancelled-turns', passed: true });
  report.passed = true;
} finally {
  await server?.stop();
  await provider.close();
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
