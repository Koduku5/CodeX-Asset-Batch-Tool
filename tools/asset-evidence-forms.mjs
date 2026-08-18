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
    cases: null,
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
    else if (key === '--cases') result.cases = resolve(value);
    else if (key === '--output') result.output = resolve(value);
    else if (key === '--concurrency') result.concurrency = Number(value);
    else if (key === '--model') result.model = value;
    else if (key === '--reasoning') result.reasoningEffort = value;
    else throw new Error(`Unknown argument: ${key}`);
  }
  if (!result.prompts || !result.cases || !result.output) {
    throw new Error('--prompts, --cases and --output are required');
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
  resolve('engine/asset_evidence_compiler/visual-form-receipt.schema.json'),
  'utf8'
));
const { $schema: _schemaDialect, title: _schemaTitle, ...schemaCore } = rawSchema;
const existing = new Set((await readdir(argumentsValue.output, { withFileTypes: true }))
  .filter((entry) => entry.isFile() && /^VF-[a-f0-9]+\.json$/u.test(entry.name))
  .map((entry) => entry.name));
const promptFiles = (await readdir(argumentsValue.prompts, { withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name.endsWith('.txt'))
  .map((entry) => entry.name)
  .filter((name) => !existing.has(name.replace(/\.txt$/u, '.json')))
  .sort();
if (!promptFiles.length) {
  emit({ type: 'run.skipped', reason: 'all visual form receipts already exist' });
  process.exit(0);
}

const codex = new Codex(createCodexSdkOptions());
const startedAt = Date.now();
let nextIndex = 0;
const results = [];

const runCase = async (filename) => {
  const caseId = basename(filename, '.txt');
  const [prompt, caseValue] = await Promise.all([
    readFile(join(argumentsValue.prompts, filename), 'utf8'),
    readFile(join(argumentsValue.cases, `${caseId}.json`), 'utf8').then(JSON.parse)
  ]);
  const outputSchema = structuredClone(schemaCore);
  outputSchema.properties.caseId = { type: 'string', enum: [caseId] };
  outputSchema.properties.entityId = { type: 'string', enum: [caseValue.entityId] };
  const appearanceIdSchema = {
    type: 'string',
    enum: caseValue.appearances.map((row) => row.appearanceId)
  };
  const eventIdSchema = {
    type: 'string',
    enum: caseValue.changeEvents.map((row) => row.eventId)
  };
  const evidenceIdSchema = {
    type: 'string',
    enum: caseValue.evidence.map((row) => row.blockId)
  };
  outputSchema.properties.forms.items.properties.appearanceIds.items = appearanceIdSchema;
  outputSchema.properties.forms.items.properties.eventIds.items = eventIdSchema;
  outputSchema.properties.forms.items.properties.evidenceBlockIds.items = evidenceIdSchema;
  outputSchema.properties.forms.items.properties.visualFacts.items
    .properties.evidenceBlockIds.items = evidenceIdSchema;
  outputSchema.properties.neutralAppearanceIds.items = appearanceIdSchema;
  outputSchema.properties.nonVisualAppearanceIds.items = appearanceIdSchema;
  outputSchema.properties.transitions.items.properties.eventId = eventIdSchema;
  outputSchema.properties.transitions.items.properties.evidenceBlockIds.items = evidenceIdSchema;
  outputSchema.properties.unresolved.items.properties.evidenceBlockIds.items = evidenceIdSchema;

  const caseStartedAt = Date.now();
  emit({
    type: 'case.started',
    caseId,
    entity: caseValue.canonicalSurface,
    appearanceCount: caseValue.appearances.length
  });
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
  const receipt = parseAgentJson(turn.finalResponse, `${caseId} visual form receipt`);
  const durationMs = Date.now() - caseStartedAt;
  const metadata = {
    caseId,
    entityId: caseValue.entityId,
    entity: caseValue.canonicalSurface,
    durationMs,
    threadId: thread.id,
    usage: turn.usage,
    model: argumentsValue.model,
    reasoningEffort: argumentsValue.reasoningEffort
  };
  await Promise.all([
    writeFile(join(argumentsValue.output, `${caseId}.json`), `${JSON.stringify(receipt, null, 2)}\n`, 'utf8'),
    writeFile(join(argumentsValue.output, `${caseId}.meta.json`), `${JSON.stringify(metadata, null, 2)}\n`, 'utf8')
  ]);
  emit({ type: 'case.completed', caseId, durationMs, usage: turn.usage });
  return metadata;
};

const worker = async () => {
  while (true) {
    const index = nextIndex;
    nextIndex += 1;
    if (index >= promptFiles.length) return;
    const filename = promptFiles[index];
    try {
      results.push(await runCase(filename));
    } catch (error) {
      const caseId = basename(filename, '.txt');
      const failure = { caseId, error: String(error?.message || error), durationMs: null };
      results.push(failure);
      emit({ type: 'case.failed', ...failure });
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
  caseCount: results.length,
  completedCount: results.filter((result) => result.usage).length,
  failedCount: results.filter((result) => !result.usage).length,
  aggregateAgentTimeMs: results.reduce((total, result) => total + Number(result.durationMs || 0), 0),
  cases: results.sort((left, right) => left.caseId.localeCompare(right.caseId))
};
await writeFile(join(argumentsValue.output, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
emit({ type: 'run.completed', report });
if (report.failedCount) process.exitCode = 1;
