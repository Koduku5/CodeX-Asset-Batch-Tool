import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';

import { Codex } from '@openai/codex-sdk';

import { analysisSdkSchema } from '../src/server/codex-agent/contracts.mjs';
import { withClosedNativeSkillTaskBoundary } from '../src/server/codex-agent/native-skill-task-boundary.mjs';
import { parseAgentJson } from '../src/server/codex-agent/result-validation.mjs';
import { inspectV3SoftwareSkills, verifyV3SoftwareSkills } from '../src/server/codex-agent/software-skill-integrity.mjs';
import { codexThreadRuntimeOptions } from '../src/server/codex-runtime-config.mjs';
import { createCodexSdkOptions } from '../src/server/codex-sdk-options.mjs';

const parseArguments = (values) => {
  const result = {
    input: null,
    output: null,
    concurrency: 3,
    model: 'gpt-5.6-sol',
    reasoningEffort: 'medium',
    packet: null
  };
  for (let index = 0; index < values.length; index += 1) {
    const key = values[index];
    const value = values[index + 1];
    if (!value || !key.startsWith('--')) throw new Error(`Invalid argument: ${key}`);
    index += 1;
    if (key === '--input') result.input = resolve(value);
    else if (key === '--output') result.output = resolve(value);
    else if (key === '--concurrency') result.concurrency = Number(value);
    else if (key === '--model') result.model = value;
    else if (key === '--reasoning') result.reasoningEffort = value;
    else if (key === '--packet') result.packet = value;
    else throw new Error(`Unknown argument: ${key}`);
  }
  if (!result.input || !result.output) throw new Error('--input and --output are required');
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
const skillSnapshot = await inspectV3SoftwareSkills(resolve('skills/registry.json'));
const nativeSkillResources = await Promise.all([
  skillSnapshot.episodeAssetSkillPath,
  ...skillSnapshot.episodeAssetReferencePaths
].map(async (path, index) => ({
  name: index === 0 ? 'SKILL.md' : `references/${basename(path)}`,
  content: await readFile(path, 'utf8')
})));
const withObservationSkill = (prompt) => withClosedNativeSkillTaskBoundary(prompt, {
  skillId: 'ka-episode-asset-analysis', resources: nativeSkillResources
});
const schemaPath = resolve('engine/asset_evidence_compiler/observation-receipt.schema.json');
const rawSchema = JSON.parse(await readFile(schemaPath, 'utf8'));
const { $schema: _schemaDialect, title: _schemaTitle, ...schemaCore } = rawSchema;
let promptFiles = (await readdir(join(argumentsValue.input, 'prompts'), { withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name.endsWith('.txt'))
  .map((entry) => entry.name)
  .filter((name) => !argumentsValue.packet || basename(name, '.txt') === argumentsValue.packet)
  .sort();
if (!promptFiles.length) throw new Error('No matching observation prompt files');
await mkdir(argumentsValue.output, { recursive: true });
const existingReceipts = new Set((await readdir(argumentsValue.output, { withFileTypes: true }))
  .filter((entry) => entry.isFile() && /^EP\d+-P\d+\.json$/u.test(entry.name))
  .map((entry) => entry.name));
promptFiles = promptFiles.filter((name) => !existingReceipts.has(name.replace(/\.txt$/u, '.json')));
if (!promptFiles.length) {
  emit({ type: 'run.skipped', reason: 'all observation receipts already exist' });
  process.exit(0);
}

const codex = new Codex(createCodexSdkOptions());
const startedAt = Date.now();
let nextIndex = 0;
const results = [];

const runPacket = async (filename) => {
  const packetId = basename(filename, '.txt');
  const prompt = await readFile(join(argumentsValue.input, 'prompts', filename), 'utf8');
  const outputSchema = structuredClone(schemaCore);
  outputSchema.properties.packetId = { type: 'string', enum: [packetId] };
  const packetStartedAt = Date.now();
  emit({ type: 'packet.started', packetId });
  const thread = codex.startThread({
    workingDirectory: skillSnapshot.skillsRoot,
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
  const turn = await thread.run(withObservationSkill(prompt), {
    outputSchema: analysisSdkSchema(outputSchema)
  });
  const receipt = parseAgentJson(turn.finalResponse, `${packetId} observation receipt`);
  await verifyV3SoftwareSkills(skillSnapshot);
  const durationMs = Date.now() - packetStartedAt;
  const metadata = {
    packetId,
    durationMs,
    threadId: thread.id,
    usage: turn.usage,
    skill: { id: skillSnapshot.id, sha256: skillSnapshot.sha256 },
    model: argumentsValue.model,
    reasoningEffort: argumentsValue.reasoningEffort
  };
  await Promise.all([
    writeFile(join(argumentsValue.output, `${packetId}.json`), `${JSON.stringify(receipt, null, 2)}\n`, 'utf8'),
    writeFile(join(argumentsValue.output, `${packetId}.meta.json`), `${JSON.stringify(metadata, null, 2)}\n`, 'utf8')
  ]);
  emit({ type: 'packet.completed', packetId, durationMs, usage: turn.usage });
  return metadata;
};

const worker = async () => {
  while (true) {
    const index = nextIndex;
    nextIndex += 1;
    if (index >= promptFiles.length) return;
    const filename = promptFiles[index];
    try {
      results.push(await runPacket(filename));
    } catch (error) {
      const packetId = basename(filename, '.txt');
      const failure = {
        packetId,
        error: String(error?.message || error),
        durationMs: null
      };
      results.push(failure);
      emit({ type: 'packet.failed', ...failure });
    }
  }
};

await Promise.all(Array.from(
  { length: Math.min(argumentsValue.concurrency, promptFiles.length) },
  () => worker()
));

const aggregateUsage = results.reduce((total, result) => {
  for (const key of [
    'input_tokens',
    'cached_input_tokens',
    'cache_write_input_tokens',
    'output_tokens',
    'reasoning_output_tokens'
  ]) total[key] += Number(result.usage?.[key] || 0);
  return total;
}, {
  input_tokens: 0,
  cached_input_tokens: 0,
  cache_write_input_tokens: 0,
  output_tokens: 0,
  reasoning_output_tokens: 0
});
const report = {
  schemaVersion: 1,
  startedAt: new Date(startedAt).toISOString(),
  finishedAt: new Date().toISOString(),
  wallTimeMs: Date.now() - startedAt,
  concurrency: argumentsValue.concurrency,
  model: argumentsValue.model,
  reasoningEffort: argumentsValue.reasoningEffort,
  skill: { id: skillSnapshot.id, sha256: skillSnapshot.sha256 },
  packetCount: results.length,
  completedCount: results.filter((result) => result.usage).length,
  failedCount: results.filter((result) => !result.usage).length,
  aggregateAgentTimeMs: results.reduce((total, result) => total + Number(result.durationMs || 0), 0),
  aggregateUsage,
  packets: results.sort((left, right) => left.packetId.localeCompare(right.packetId))
};
await writeFile(join(argumentsValue.output, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
emit({ type: 'run.completed', report });
if (report.failedCount) process.exitCode = 1;
