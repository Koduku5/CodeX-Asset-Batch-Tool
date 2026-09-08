import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createCodexAppServerClient } from '../../src/server/codex-app-server/client.mjs';
import { makeImagegenExecScript } from '../../engine/scripts/lib/imagegen-exec-script.mjs';
import { managedTurnInput } from '../../src/server/imagegen-production-coordinator-contracts.mjs';
import { buildManagedWarningPrefixedInput } from '../../src/server/managed-codex-workspace/thread-display.mjs';
import { isolatedEnvironment, localProvider, spawnAppServer, waitUntil } from './probe-support.mjs';

// Actual App Server transport, with an isolated home and a loopback-only fake
// model. This does not invoke ImageGen or read the user's authentication.
const root = resolve(process.argv[2]);
const executable = process.argv[3];
assert.ok(executable, 'Supply the installed App Server executable as argument 2');
const payloads = [];
const provider = await localProvider({ onRequest: (request) => payloads.push(request) });
const environment = await isolatedEnvironment(join(root, 'isolated'), provider.url);
const servers = [];
const start = async () => {
  const server = spawnAppServer(executable, environment);
  servers.push(server);
  const client = createCodexAppServerClient({ connection: {
    request: (method, params) => server.request(method, params),
    notify: async (method, params) => server.notify(method, params),
    close: () => server.stop()
  } });
  const handshake = await client.initialize();
  return { server, client, handshake };
};
const report = { cases: [], realModelCalls: 0, realImagegenCalls: 0 };
try {
  let runtime = await start();
  report.runtime = runtime.handshake.userAgent;
  for (let index = 1; index <= 2; index += 1) {
    const prompt = `LOCAL_PRIVATE_IMAGE_PROMPT_${index}\n本机测试内容，不请求真实出图。`;
    const script = makeImagegenExecScript({ prompt });
    const instructions = buildManagedWarningPrefixedInput(managedTurnInput({ execScript: script })[0].text);
    const { thread } = await runtime.client.startThread({ cwd: environment.cwd, developerInstructions: instructions });
    const { turn } = await runtime.client.startTurn({ threadId: thread.id, input: [] });
    const completed = await waitUntil(() => runtime.server.events.find((event) => event.method === 'turn/completed'
      && event.params.threadId === thread.id && event.params.turn.id === turn.id), 'background turn completion');
    assert.equal(completed.params.turn.status, 'completed');
    const developerMessages = payloads.at(-1).input.filter((item) => item.role === 'developer');
    assert.ok(JSON.stringify(developerMessages).includes(JSON.stringify(script).slice(1, -1)),
      'the exact prepared ImageGen call must reach the model through developer instructions');
    const read = await runtime.client.readThread(thread.id, { includeTurns: true });
    assert.ok(!read.thread.turns.some((entry) => entry.items.some((item) => item.type === 'userMessage')));
    const displayed = JSON.stringify({ events: runtime.server.events, turns: read.thread.turns });
    assert.doesNotMatch(displayed, /LOCAL_PRIVATE_IMAGE_PROMPT_|functions\.exec|此任务由 KA/u);
    const callsBeforeRestart = provider.requests.length;
    await runtime.server.stop();
    runtime = await start();
    const recovered = await runtime.client.readThread(thread.id, { includeTurns: true });
    const recoveredTurn = recovered.thread.turns.find((entry) => entry.id === turn.id);
    assert.equal(recoveredTurn.status, 'completed');
    assert.doesNotMatch(JSON.stringify(recovered.thread.turns), /LOCAL_PRIVATE_IMAGE_PROMPT_|functions\.exec|此任务由 KA/u);
    assert.equal(provider.requests.length, callsBeforeRestart);
    report.cases.push({ item: index, passed: true, privatePayloadReachedModel: true,
      userMessageCount: 0, internalTextAbsentFromEventsAndHistory: true,
      recoveredAfterRestartWithoutModelCall: true });
  }
  report.passed = true;
} finally {
  await Promise.all(servers.map((server) => server.stop()));
  await provider.close();
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
