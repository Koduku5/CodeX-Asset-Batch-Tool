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
    output: null,
    schema: null,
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
    else if (key === '--output') result.output = resolve(value);
    else if (key === '--schema') result.schema = resolve(value);
    else if (key === '--concurrency') result.concurrency = Number(value);
    else if (key === '--model') result.model = value;
    else if (key === '--reasoning') result.reasoningEffort = value;
    else throw new Error(`Unknown argument: ${key}`);
  }
  if (!result.prompts || !result.output || !result.schema) {
    throw new Error('--prompts, --output and --schema are required');
  }
  return result;
};

const emit = (event) => process.stdout.write(`${JSON.stringify({
  at: new Date().toISOString(),
  ...event
})}\n`);

const argumentsValue = parseArguments(process.argv.slice(2));
await mkdir(argumentsValue.output, { recursive: true });
const rawSchema = JSON.parse(await readFile(argumentsValue.schema, 'utf8'));
const { $schema: _schemaDialect, title: _schemaTitle, ...outputSchema } = rawSchema;
const existing = new Set((await readdir(argumentsValue.output, { withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
  .map((entry) => entry.name));
const promptFiles = (await readdir(argumentsValue.prompts, { withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name.endsWith('.txt'))
  .map((entry) => entry.name)
  .filter((name) => !existing.has(name.replace(/\.txt$/u, '.json')))
  .sort();
const codex = new Codex(createCodexSdkOptions());
const startedAt = Date.now();
let nextIndex = 0;
const results = [];

const runBatch = async (filename) => {
  const batchId = basename(filename, '.txt');
  const prompt = await readFile(join(argumentsValue.prompts, filename), 'utf8');
  const batchStartedAt = Date.now();
  emit({ type: 'batch.started', batchId });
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
  const receipt = parseAgentJson(turn.finalResponse, `${batchId} batch receipt`);
  const durationMs = Date.now() - batchStartedAt;
  const metadata = {
    batchId,
    durationMs,
    threadId: thread.id,
    usage: turn.usage,
    model: argumentsValue.model,
    reasoningEffort: argumentsValue.reasoningEffort
  };
  await Promise.all([
    writeFile(join(argumentsValue.output, `${batchId}.json`), `${JSON.stringify(receipt, null, 2)}\n`, 'utf8'),
    writeFile(join(argumentsValue.output, `${batchId}.meta.json`), `${JSON.stringify(metadata, null, 2)}\n`, 'utf8')
  ]);
  emit({ type: 'batch.completed', batchId, durationMs, usage: turn.usage });
  return metadata;
};

const worker = async () => {
  while (true) {
    const index = nextIndex;
    nextIndex += 1;
    if (index >= promptFiles.length) return;
    const filename = promptFiles[index];
    try {
      results.push(await runBatch(filename));
    } catch (error) {
      results.push({
        batchId: basename(filename, '.txt'),
        error: String(error?.message || error),
        durationMs: null
      });
    }
  }
};

await Promise.all(Array.from(
  { length: Math.min(argumentsValue.concurrency, promptFiles.length) },
  () => worker()
));
const report = {
  schemaVersion: 1,
  wallTimeMs: Date.now() - startedAt,
  concurrency: argumentsValue.concurrency,
  batchCount: results.length,
  completedCount: results.filter((result) => result.usage).length,
  failedCount: results.filter((result) => !result.usage).length,
  aggregateAgentTimeMs: results.reduce((total, result) => total + Number(result.durationMs || 0), 0),
  batches: results.sort((left, right) => left.batchId.localeCompare(right.batchId))
};
await writeFile(join(argumentsValue.output, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
emit({ type: 'run.completed', report });
if (report.failedCount) process.exitCode = 1;
