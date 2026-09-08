import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, join } from 'node:path';
import { isolatedEnvironment, waitUntil } from '../background-runtime/probe-support.mjs';
import { createCodexSdkOptions } from '../../src/server/codex-sdk-options.mjs';
import { resolveBundledCodexRuntime } from '../../src/server/codex-local-runtime.mjs';
import { createPromptBranchSdkClient } from '../../src/server/prompt-branch-classification/sdk-attempt.mjs';
import { createPromptBranchSdkRunner } from '../../src/server/prompt-branch-classification/sdk-runner.mjs';
import { pageSchema } from '../../src/server/prompt-branch-classification/contracts.mjs';
const root = resolve(process.argv[2] ?? '.scratch/prompt-fill-sdk/runtime');
await mkdir(root, { recursive: true });
const requests = [];
const pending = new Set();
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (req.method !== 'POST' || !req.url.endsWith('/responses')) { res.writeHead(404).end(); return; }
  const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  requests.push(request);
  if (JSON.stringify(request.input).includes('HOLD_LOCAL_PROBE')) {
    pending.add(res);
    res.once('close', () => pending.delete(res));
    return;
  }
  const reference = Object.hasOwn(request.text.format.schema.properties, 'observations');
  const output = reference ? { observations: ['黑色衣服'] }
    : { selectedConditionModuleIds: ['human'], placeholderValues: { slot_1: '暖光' } };
  const text = JSON.stringify(output);
  const item = { id: `msg_${requests.length}`, type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }] };
  const response = { id: `resp_${requests.length}`, object: 'response', created_at: Math.floor(Date.now() / 1000),
    model: 'local-probe', status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: text },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response }
  ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  res.end();
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const environment = await isolatedEnvironment(root, `http://127.0.0.1:${server.address().port}/v1`);
const runtime = resolveBundledCodexRuntime();
const options = createCodexSdkOptions({ runtime, environment: environment.env });
const runner = createPromptBranchSdkRunner({
  createCodex: () => createPromptBranchSdkClient(options),
  readRuntimeConfig: async () => ({ model: 'local-probe', reasoningEffort: 'low' })
});
const makeSession = (name = '小明') => {
  const item = { key: '角色:CHAR-001', assetName: name, candidates: [{ id: 'human' }],
    placeholderPlan: [{ field: 'Lighting', marker: '【由 Agent 填写】', occurrence: 1, instruction: '根据制作说明填写光线' }] };
  const page = { page: 1, items: [item], outputSchema: pageSchema([item]) };
  const saved = [];
  return { pendingPages: [page], pages: [page], pendingReferenceAnalyses: [], saved,
    referenceObservationsForPage: () => [], saveReferenceAnalysis: async (_, value) => value,
    validatePageResult: (_, value) => value.assignments,
    savePageResult: async (_, value) => { saved.push(value); return value; }
  };
};
const report = { runtime: runtime.version, cases: [] };
try {
  const state = makeSession();
  const result = await runner.run({ session: state });
  assert.equal(result.failures.length, 0);
  assert.equal(state.saved[0][0].placeholderValues[0].value, '暖光');
  assert.equal(requests[0].text.format.type, 'json_schema');
  assert.deepEqual(Object.keys(requests[0].text.format.schema.properties), ['selectedConditionModuleIds', 'placeholderValues']);
  assert.doesNotMatch(JSON.stringify(requests[0].input), /此任务由|请勿在 Codex|claim=/u);
  const toolNames = (requests[0].tools ?? []).map((tool) => tool.name ?? tool.type);
  assert.ok(!toolNames.some((name) => /exec|shell|image_gen|mcp|browser|apply_patch|spawn_agent/.test(name)), JSON.stringify(toolNames));
  report.cases.push({ name: 'real-sdk-structured-filling', passed: true, tools: toolNames });
  console.log('PASS real-sdk-structured-filling');

  const source = join(root, 'reference.png');
  await writeFile(source, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
  const fingerprint = createHash('sha256').update(await readFile(source)).digest('hex');
  const referenceState = makeSession();
  referenceState.pendingPages[0].items[0].referenceAnalysisFingerprint = fingerprint;
  referenceState.pendingReferenceAnalyses = [{ fingerprint, referenceSha256: [fingerprint], localImagePaths: [source] }];
  let observations = [];
  referenceState.saveReferenceAnalysis = async (_, value) => { observations = value.observations; return value; };
  referenceState.referenceObservationsForPage = () => observations;
  const referenceResult = await runner.run({ session: referenceState });
  assert.equal(referenceResult.failures.length, 0);
  assert.equal(referenceResult.attemptCount, 2);
  assert.match(JSON.stringify(requests.at(-2).input), /input_image/u);
  assert.match(JSON.stringify(requests.at(-1).input), /黑色衣服/u);
  report.cases.push({ name: 'real-sdk-reference-then-fill', passed: true });
  console.log('PASS real-sdk-reference-then-fill');

  const controller = new AbortController();
  const cancelled = makeSession('HOLD_LOCAL_PROBE');
  const running = runner.run({ session: cancelled, signal: controller.signal });
  const asserted = assert.rejects(running, { code: 'CODEX_CLASSIFICATION_ABORTED' });
  await waitUntil(() => pending.size > 0, 'SDK request reached local provider');
  controller.abort();
  await asserted;
  await waitUntil(() => pending.size === 0, 'SDK child closes cancelled request');
  assert.deepEqual(cancelled.saved, []);
  report.cases.push({ name: 'real-sdk-cancellation-and-process-cleanup', passed: true });
  console.log('PASS real-sdk-cancellation-and-process-cleanup');
  report.passed = true;
} catch (error) {
  report.error = { message: error.message, stack: error.stack };
  console.error(error);
  process.exitCode = 1;
} finally {
  for (const res of pending) res.destroy();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  report.requests = requests.map((request) => ({ model: request.model, tools: request.tools, format: request.text?.format }));
  await writeFile(join(root, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, report: join(root, 'report.json') }));
}
