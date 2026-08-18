import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';

import { Codex } from '@openai/codex-sdk';

import { analysisSdkSchema } from '../src/server/codex-agent/contracts.mjs';
import { parseAgentJson } from '../src/server/codex-agent/result-validation.mjs';
import { codexThreadRuntimeOptions } from '../src/server/codex-runtime-config.mjs';
import { createCodexSdkOptions } from '../src/server/codex-sdk-options.mjs';

const parseArguments = (values) => {
  const result = {
    prompts: null,
    components: null,
    output: null,
    concurrency: 3,
    model: 'gpt-5.6-sol',
    reasoningEffort: 'medium'
  };
  for (let index = 0; index < values.length; index += 1) {
    const key = values[index];
    const value = values[index + 1];
    if (!value || !key.startsWith('--')) throw new Error(`Invalid argument: ${key}`);
    index += 1;
    if (key === '--prompts') result.prompts = resolve(value);
    else if (key === '--components') result.components = resolve(value);
    else if (key === '--output') result.output = resolve(value);
    else if (key === '--concurrency') result.concurrency = Number(value);
    else if (key === '--model') result.model = value;
    else if (key === '--reasoning') result.reasoningEffort = value;
    else throw new Error(`Unknown argument: ${key}`);
  }
  if (!result.prompts || !result.components || !result.output) {
    throw new Error('--prompts, --components and --output are required');
  }
  if (!Number.isInteger(result.concurrency) || result.concurrency < 1 || result.concurrency > 12) {
    throw new Error('--concurrency must be an integer from 1 through 12');
  }
  return result;
};

const emit = (event) => process.stdout.write(`${JSON.stringify({
  at: new Date().toISOString(),
  ...event
})}\n`);

const argumentsValue = parseArguments(process.argv.slice(2));
await mkdir(argumentsValue.output, { recursive: true });
const rawSchema = JSON.parse(await readFile(
  resolve('engine/asset_evidence_compiler/adjudication-receipt.schema.json'),
  'utf8'
));
const { $schema: _schemaDialect, title: _schemaTitle, ...schemaCore } = rawSchema;
const existing = new Set((await readdir(argumentsValue.output, { withFileTypes: true }))
  .filter((entry) => entry.isFile() && /^RC-\d+\.json$/u.test(entry.name))
  .map((entry) => entry.name));
const promptFiles = (await readdir(argumentsValue.prompts, { withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name.endsWith('.txt'))
  .map((entry) => entry.name)
  .filter((name) => !existing.has(name.replace(/\.txt$/u, '.json')))
  .sort();
if (!promptFiles.length) {
  emit({ type: 'run.skipped', reason: 'all adjudication receipts already exist' });
  process.exit(0);
}

const codex = new Codex(createCodexSdkOptions());
const startedAt = Date.now();
let nextIndex = 0;
const results = [];

const runComponent = async (filename) => {
  const componentId = basename(filename, '.txt');
  const [prompt, component] = await Promise.all([
    readFile(join(argumentsValue.prompts, filename), 'utf8'),
    readFile(join(argumentsValue.components, `${componentId}.json`), 'utf8').then(JSON.parse)
  ]);
  const outputSchema = structuredClone(schemaCore);
  outputSchema.properties.componentId = { type: 'string', enum: [componentId] };
  const memberIdSchema = { type: 'string', enum: component.memberIds };
  outputSchema.properties.entityGroups.items.properties.memberIds.items = memberIdSchema;
  outputSchema.$defs.pairDecision.properties.leftId = memberIdSchema;
  outputSchema.$defs.pairDecision.properties.rightId = memberIdSchema;
  const componentStartedAt = Date.now();
  emit({ type: 'component.started', componentId, memberCount: component.memberIds.length });
  const thread = codex.startThread({
    workingDirectory: resolve('.'),
    skipGitRepoCheck: true,
    sandboxMode: 'read-only',
    networkAccessEnabled: false,
    webSearchMode: 'disabled',
    approvalPolicy: 'never',
    ...codexThreadRuntimeOptions({
      model: argumentsValue.model,
      reasoningEffort: argumentsValue.reasoningEffort,
      analysisConcurrency: argumentsValue.concurrency
    })
  });
  const turn = await thread.run(prompt, { outputSchema: analysisSdkSchema(outputSchema) });
  const receipt = parseAgentJson(turn.finalResponse, `${componentId} adjudication receipt`);
  const durationMs = Date.now() - componentStartedAt;
  const metadata = {
    componentId,
    durationMs,
    threadId: thread.id,
    usage: turn.usage,
    model: argumentsValue.model,
    reasoningEffort: argumentsValue.reasoningEffort
  };
  await Promise.all([
    writeFile(join(argumentsValue.output, `${componentId}.json`), `${JSON.stringify(receipt, null, 2)}\n`, 'utf8'),
    writeFile(join(argumentsValue.output, `${componentId}.meta.json`), `${JSON.stringify(metadata, null, 2)}\n`, 'utf8')
  ]);
  emit({ type: 'component.completed', componentId, durationMs, usage: turn.usage });
  return metadata;
};

const worker = async () => {
  while (true) {
    const index = nextIndex;
    nextIndex += 1;
    if (index >= promptFiles.length) return;
    const filename = promptFiles[index];
    try {
      results.push(await runComponent(filename));
    } catch (error) {
      const componentId = basename(filename, '.txt');
      const failure = { componentId, error: String(error?.message || error), durationMs: null };
      results.push(failure);
      emit({ type: 'component.failed', ...failure });
    }
  }
};

await Promise.all(Array.from(
  { length: Math.min(argumentsValue.concurrency, promptFiles.length) },
  () => worker()
));
const report = {
  schemaVersion: 1,
  startedAt: new Date(startedAt).toISOString(),
  finishedAt: new Date().toISOString(),
  wallTimeMs: Date.now() - startedAt,
  concurrency: argumentsValue.concurrency,
  componentCount: results.length,
  completedCount: results.filter((result) => result.usage).length,
  failedCount: results.filter((result) => !result.usage).length,
  aggregateAgentTimeMs: results.reduce((total, result) => total + Number(result.durationMs || 0), 0),
  packets: results.sort((left, right) => left.componentId.localeCompare(right.componentId))
};
await writeFile(join(argumentsValue.output, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
emit({ type: 'run.completed', report });
if (report.failedCount) process.exitCode = 1;

