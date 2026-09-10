import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCodexSdkOptions } from '../src/server/codex-sdk-options.mjs';
import { createJsonlRpcConnection } from '../src/server/codex-app-server/jsonl-rpc-connection.mjs';
import { createCodexAppServerClient } from '../src/server/codex-app-server/client.mjs';
import { createScreenplayCodexTurnPorts } from '../src/server/screenplay-codex-turn-ports.mjs';
import { runParallelAssetMatching } from '../src/server/screenplay-pipeline/parallel-asset-matching.mjs';
import { BUNDLED_SCREENPLAY_PROMPT_ROOT, readScreenplayAgentPrompt } from '../src/server/screenplay-pipeline/agent-prompt-resource.mjs';
import { compactMatchingInput, compactCoverageWireInput } from '../src/server/screenplay-pipeline/matching-input.mjs';
import { extractEpisodeCandidates } from '../src/server/screenplay-pipeline/episode-candidate-extraction.mjs';
import { readEpisodeExtractionState } from '../src/server/screenplay-pipeline/episode-extraction-state.mjs';
import { createScreenplayRecallAcceptanceCases, createNativeEpisodeAcceptanceFixture } from './test-fixtures/screenplay-recall-acceptance.mjs';
import { buildAnalysisReport, compareFrozenCandidateEncoders } from './screenplay-analysis-report.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sha = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const save = async (path, value) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, `${JSON.stringify(value, null, 2)}\n`); };
const safeError = error => ({ code: error.code ?? error.name, message: error.message,
  outcomeUnknown: error.outcomeUnknown ?? false, failureCode: error.failureCode ?? null });

// Expected relationships come only from authored gold, never from model output.
// A valid schema alone does not pass this semantic check.
export function evaluateRecallAcceptance(fixture, result, checkpoints = []) {
  const operations = result?.operations ?? [];
  const owner = id => operations.find(operation => operation.candidateIds.includes(id));
  const identity = operation => operation?.entityId || operation?.identityCandidateId;
  const checks = [];
  const check = (kind, targets, passed, observed) => checks.push({ kind, targets, passed: Boolean(passed), observed });
  const edges = checkpoints.flatMap(value => value?.edges ?? []);
  for (const [left, right] of fixture.expected.necessaryComparisons ?? []) check('necessary_comparison', [left, right],
    edges.some(edge => [edge.leftCandidateId, edge.rightCandidateId].includes(left) && [edge.leftCandidateId, edge.rightCandidateId].includes(right)),
    edges.filter(edge => [edge.leftCandidateId, edge.rightCandidateId].includes(left)));
  for (const group of fixture.expected.sameEntity ?? []) check('same_entity', group,
    group.every(id => owner(id) && identity(owner(id)) === identity(owner(group[0])) && owner(id).decision !== 'pending'), group.map(owner));
  for (const [left, right] of fixture.expected.differentEntities ?? []) check('different_entities', [left, right],
    owner(left) && owner(right) && identity(owner(left)) !== identity(owner(right)) && owner(left).decision !== 'pending' && owner(right).decision !== 'pending',
    [owner(left), owner(right)]);
  for (const [left, right] of fixture.expected.sameVisual ?? []) check('same_visual', [left, right],
    owner(left) && owner(left) === owner(right) && owner(left).decision !== 'pending', [owner(left), owner(right)]);
  for (const [left, right] of fixture.expected.differentVisuals ?? []) check('different_visuals', [left, right],
    owner(left) && owner(right) && owner(left) !== owner(right) && owner(left).decision !== 'pending' && owner(right).decision !== 'pending', [owner(left), owner(right)]);
  for (const id of fixture.expected.pending ?? []) check('pending', [id], owner(id)?.decision === 'pending', owner(id));
  for (const group of fixture.expected.sourceInsufficient ?? []) check('source_insufficient', group,
    group.every(id => owner(id)?.decision === 'pending') && checkpoints.some(value => value?.status === 'source_insufficient'), group.map(owner));
  for (const [left, right] of fixture.expected.forbiddenAutomaticMerge ?? []) check('forbidden_automatic_merge', [left, right],
    owner(left) && owner(right) && (identity(owner(left)) !== identity(owner(right)) || owner(left).decision === 'pending' && owner(right).decision === 'pending'), [owner(left), owner(right)]);
  for (const reuse of fixture.expected.reuseVisuals ?? []) check('reuse_visual', [reuse.candidate],
    owner(reuse.candidate)?.decision === 'reuse' && ['entityId', 'visualId', 'visualVersion'].every(key => owner(reuse.candidate)[key] === reuse[key]), owner(reuse.candidate));
  for (const id of fixture.expected.defaultAmbiguity ?? []) check('default_ambiguity', [id], owner(id)?.decision === 'pending', owner(id));
  for (const id of fixture.expected.requiresCandidateRepair ?? []) check('candidate_repair_detected', [id],
    checkpoints.some(value => (value?.candidateRepairRequests ?? []).some(request => request.candidateIds.includes(id))), null);
  const consumed = operations.flatMap(operation => operation.candidateIds);
  const expectedIds = fixture.episodeCandidateResults.flatMap(episode => episode.candidates.map(candidate => candidate.candidateId));
  check('all_candidates_once', expectedIds, consumed.length === expectedIds.length && new Set(consumed).size === expectedIds.length
    && expectedIds.every(id => consumed.includes(id)), consumed);
  return { passed: checks.every(check => check.passed), checks, provenance: fixture.provenance,
    limitation: fixture.expected.mustRecheckPriorComparison ? 'This fresh live run checks final counterevidence reasoning only; prior-decision invalidation is covered separately by engineering recovery tests.'
      : 'Authored frozen-candidate semantic acceptance does not establish independent extraction recall or valid native repair receipts.' };
}

async function sessionFiles(root) {
  const files = [];
  for (const entry of await readdir(root, { withFileTypes: true }).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error))) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) files.push(...await sessionFiles(path));
    else if (entry.name.endsWith('.jsonl')) {
      const rows = []; let malformedLines = 0;
      for (const line of (await readFile(path, 'utf8')).split('\n').filter(line => line.trim())) {
        try { rows.push(JSON.parse(line)); } catch { malformedLines++; }
      }
      files.push({ path, rows, malformedLines });
    }
  }
  return files;
}
export { sessionFiles as readAcceptanceSessionFiles };

export async function reassessRecallArtifact({ runRoot, caseId, outputPath, rationale, specificationReferences }) {
  const fixture = createScreenplayRecallAcceptanceCases().find(item => item.caseId === caseId);
  if (!fixture || !rationale || !specificationReferences?.length) throw new Error('Gold reassessment requires a known fixture, rationale and specification references.');
  const caseRoot = join(resolve(runRoot), caseId), originalFixture = JSON.parse(await readFile(join(caseRoot, 'fixture.json'), 'utf8'));
  if (sha(originalFixture.episodeCandidateResults) !== sha(fixture.episodeCandidateResults) || originalFixture.document.sourceFingerprint !== fixture.document.sourceFingerprint) {
    throw new Error('Cannot reassess a receipt with changed candidates or source.');
  }
  const resultText = await readFile(join(caseRoot, 'result.json'), 'utf8'), result = JSON.parse(resultText);
  const checkpoints = await Promise.all((await readdir(join(caseRoot, 'checkpoints'))).filter(name => name.endsWith('.json'))
    .map(async name => JSON.parse(await readFile(join(caseRoot, 'checkpoints', name), 'utf8'))));
  const originalManifest = JSON.parse(await readFile(join(runRoot, 'manifest.json'), 'utf8'));
  const assessment = { version: 1, observedAt: new Date().toISOString(), kind: 'authored_gold_correction_without_model_rerun',
    rationale, specificationReferences, originalReceipt: { path: join(caseRoot, 'result.json'), sha256: sha(resultText),
      manifest: join(resolve(runRoot), 'manifest.json'), exactTurns: originalManifest.invocations.filter(item => item.caseId === caseId).map(({ threadId, turnId, phase }) => ({ threadId, turnId, phase })) },
    priorExpected: originalFixture.expected, revisedExpected: fixture.expected,
    semantic: evaluateRecallAcceptance(fixture, result, checkpoints), modelCalls: 0,
    limitation: 'Original run, output, failure and usage remain unchanged. This corrects the authored expectation; it does not claim a model repair or additional live run.' };
  await writeFile(resolve(outputPath), `${JSON.stringify(assessment, null, 2)}\n`, { flag: 'wx' });
  return assessment;
}

export async function runLiveRecallAcceptance({ output, caseIds = ['scar_alias'], nativeEpisode = false, model = 'gpt-6-astra', reasoningEffort = 'low', maximumConcurrentTasks = 6 } = {}) {
  if (!output) throw new Error('An explicit output directory is required.');
  const fixtures = createScreenplayRecallAcceptanceCases();
  const selected = caseIds.map(id => { const fixture = fixtures.find(item => item.caseId === id); if (!fixture) throw new Error(`Unknown case: ${id}`); return fixture; });
  if (!selected.length && !nativeEpisode) throw new Error('Select at least one semantic case or explicitly request the native episode.');
  output = resolve(output);
  await mkdir(output, { recursive: true });
  // A second run must use a new directory so identities and gold cannot overwrite prior evidence.
  const manifestPath = join(output, 'manifest.json');
  await writeFile(manifestPath, '{}\n', { flag: 'wx' });
  const isolation = await mkdtemp(join(tmpdir(), 'screenplay-recall-live-'));
  const codexHome = join(isolation, 'codex-home'), cwd = join(isolation, 'workspace');
  await mkdir(codexHome); await mkdir(cwd);
  const auth = join(codexHome, 'auth.json');
  const manifest = { version: 1, runFence: { runId: randomUUID(), executionId: randomUUID(), epoch: 1 },
    startedAt: new Date().toISOString(), status: 'prepared', model, reasoningEffort, maximumConcurrentTasks,
    wireEncoding: 'coverage_request_local_tables_v1_and_matching_request_local_references',
    isolation: { cwd, codexHome, sessions: join(codexHome, 'sessions') },
    source: { repository, gitHead: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8', windowsHide: true }).trim(),
      workingTree: 'uncommitted implementation; exact prompt and source hashes recorded below', hashes: {} }, invocations: [], cases: [] };
  let writes = Promise.resolve();
  const persist = () => { const snapshot = structuredClone(manifest); writes = writes.then(() => save(manifestPath, snapshot)); return writes; };
  let client, child, connection, unsubscribe;
  try {
    await copyFile(join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'auth.json'), auth);
    const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('CODEX_')));
    environment.CODEX_HOME = codexHome;
    const sdk = createCodexSdkOptions({ environment });
    for (const path of ['src/server/screenplay-pipeline/parallel-asset-matching.mjs', 'src/server/screenplay-pipeline/resolution-contracts.mjs',
      'src/server/screenplay-pipeline/resolution-plan.mjs', 'src/server/screenplay-pipeline/association-index.mjs',
      'src/server/screenplay-pipeline/matching-input.mjs', 'src/server/screenplay-codex-turn-ports.mjs',
      'src/server/screenplay-pipeline/resolution-requests.mjs', 'src/server/screenplay-pipeline/matching-case-plan.mjs',
      'tools/test-fixtures/screenplay-recall-acceptance.mjs', 'tools/verify-screenplay-recall-live.mjs']) {
      manifest.source.hashes[path] = sha(await readFile(join(repository, path), 'utf8'));
    }
    const prompt = await readScreenplayAgentPrompt({ sharedAssetsRoot: BUNDLED_SCREENPLAY_PROMPT_ROOT, task: 'entity_visual_merge' });
    const coveragePrompt = await readScreenplayAgentPrompt({ sharedAssetsRoot: BUNDLED_SCREENPLAY_PROMPT_ROOT, task: 'association_coverage' });
    manifest.source.promptHashes = { merge: sha(prompt), coverage: sha(coveragePrompt) };
    await save(join(output, 'prompts.json'), { prompt, coveragePrompt });
    await persist();
    child = spawn(sdk.codexPathOverride, ['app-server', '--listen', 'stdio://'], {
      cwd, env: sdk.env, shell: false, windowsHide: true, detached: false, stdio: ['pipe', 'pipe', 'pipe'] });
    connection = createJsonlRpcConnection({ child, requestTimeoutMs: 60_000 });
    client = createCodexAppServerClient({ connection, experimentalApi: true });
    manifest.appServerProcessId = child.pid;
    await client.initialize();
    const usageEvents = [];
    unsubscribe = client.subscribeNotifications({}, event => {
      if (/tokenUsage|token_count/u.test(event.method)) usageEvents.push(structuredClone(event));
    });
    const runtimeConfig = { model, reasoningEffort };
    const ports = createScreenplayCodexTurnPorts({ readRuntimeConfig: async () => runtimeConfig, workingDirectory: cwd,
      maximumConcurrentTurns: maximumConcurrentTasks, turnTimeoutMs: 600_000, withAppServerClient: operation => operation(client) });
    manifest.status = 'dispatched'; await persist();
    for (const fixture of selected) {
      const caseRoot = join(output, fixture.caseId), memory = new Map();
      const entry = { caseId: fixture.caseId, status: 'running', startedAt: new Date().toISOString(), provenance: fixture.provenance };
      manifest.cases.push(entry); await save(join(caseRoot, 'fixture.json'), fixture); await persist();
      const writeCheckpoint = async (key, value) => { memory.set(key, structuredClone(value)); await save(join(caseRoot, 'checkpoints', `${key}.json`), value); };
      const invocation = { operationId: manifest.runFence.runId, runFence: manifest.runFence, sourceFingerprint: fixture.document.sourceFingerprint,
        inputFingerprint: sha(fixture.episodeCandidateResults), rules: { fingerprint: sha({ prompt, coveragePrompt }) }, episodeCandidateResults: fixture.episodeCandidateResults };
      const runTurn = async (input, control) => {
        const { prompt: instructions, outputSchema, runtimeConfig: config, localImagePaths, ...data } = input;
        const wire = data.phase === 'association_coverage' ? compactCoverageWireInput(data)
          : data.texts && data.evidence ? compactMatchingInput(data) : data;
        const physical = { index: manifest.invocations.length + 1, caseId: fixture.caseId, phase: input.phase,
          role: 'physical_request', state: 'prepared', startedAt: new Date().toISOString(), businessInputBytes: Buffer.byteLength(JSON.stringify(wire)),
          wireEncoding: data.phase === 'association_coverage' ? 'coverage_request_local_tables_v1' : 'matching_request_local_references',
          promptHash: sha(instructions), schemaHash: sha(outputSchema), inputHash: sha(wire) };
        manifest.invocations.push(physical);
        const requestRoot = join(caseRoot, 'requests', String(physical.index).padStart(3, '0'));
        await save(`${requestRoot}-input.json`, input); await save(`${requestRoot}-wire.json`, wire); await persist();
        try {
          const outputValue = await ports.runMergeTurn(input, { ...control,
            recordThreadIdentity: async identity => { Object.assign(physical, identity); await persist(); await control.recordThreadIdentity?.(identity); },
            recordDispatchIntent: async identity => { Object.assign(physical, identity, { state: 'unknown' }); await persist(); await control.recordDispatchIntent?.(identity); },
            recordInvocationIdentity: async identity => { Object.assign(physical, identity, { state: 'dispatched' }); await persist(); await control.recordInvocationIdentity?.(identity); } });
          physical.state = 'completed'; physical.completedAt = new Date().toISOString();
          await save(`${requestRoot}-output.json`, outputValue); await persist();
          process.stdout.write(`${JSON.stringify({ caseId: fixture.caseId, phase: input.phase, index: physical.index, state: physical.state })}\n`);
          return outputValue;
        } catch (error) { physical.state = error.outcomeUnknown ? 'unknown' : 'failure'; physical.error = safeError(error); await persist(); throw error; }
      };
      try {
        const result = await runParallelAssetMatching({ invocation, runTurn, document: fixture.document, snapshot: fixture.snapshot,
          runtimeConfig, maximumConcurrentTasks, prompt, coveragePrompt,
          control: { projectId: manifest.runFence.runId, operationId: manifest.runFence.runId },
          ...(fixture.expected.requiresCandidateRepair ? { repairCandidates: async request => {
            await save(join(caseRoot, 'repair-detection.json'), request);
            throw Object.assign(new Error('Prepared candidates have no native receipts; detection proven, real repair acceptance requires an independently extracted episode.'), { code: 'ACCEPTANCE_REPAIR_DETECTED_WITHOUT_NATIVE_RECEIPT' });
          } } : {}),
          readCheckpoint: async key => memory.get(key) ?? null, writeCheckpoint });
        entry.semantic = evaluateRecallAcceptance(fixture, result, [...memory.values()]);
        entry.status = entry.semantic.passed ? 'passed' : 'semantic_failure';
        entry.metrics = result.metrics;
        await save(join(caseRoot, 'result.json'), result); await save(join(caseRoot, 'semantic.json'), entry.semantic);
      } catch (error) {
        entry.status = error.code === 'ACCEPTANCE_REPAIR_DETECTED_WITHOUT_NATIVE_RECEIPT' ? 'detection_only' : 'execution_failure'; entry.error = safeError(error);
        if (entry.status === 'detection_only') {
          entry.semantic = { passed: false, detectionPassed: true, limitation: error.message };
          await save(join(caseRoot, 'semantic.json'), entry.semantic);
        }
      }
      entry.completedAt = new Date().toISOString(); await persist();
      if (entry.status !== 'passed') { manifest.status = entry.status; break; }
    }
    if (nativeEpisode && manifest.cases.every(entry => entry.status === 'passed')) {
      const fixture = createNativeEpisodeAcceptanceFixture(), caseRoot = join(output, fixture.caseId), projectRoot = join(isolation, 'episode-project');
      const entry = { caseId: fixture.caseId, status: 'running', startedAt: new Date().toISOString(), provenance: fixture.provenance, nativeProjectRoot: projectRoot };
      manifest.cases.push(entry); await mkdir(projectRoot); await save(join(caseRoot, 'fixture.json'), fixture); await persist();
      const parentPrompt = await readScreenplayAgentPrompt({ sharedAssetsRoot: BUNDLED_SCREENPLAY_PROMPT_ROOT, task: 'episode_parent' });
      try {
        const result = await extractEpisodeCandidates({ projectId: manifest.runFence.runId, projectRoot,
          document: fixture.document, episodeIndex: 1, operationId: manifest.runFence.runId,
          recordInvocationIdentity: async identity => {
            if (!manifest.invocations.some(value => value.threadId === identity.threadId && value.turnId === identity.turnId)) {
              manifest.invocations.push({ ...identity, caseId: fixture.caseId, phase: 'episode_extraction', role: 'native_unclassified', state: 'dispatched' });
              await persist();
            }
          },
          runEpisodeSession: async invocation => {
            const tasks = await Promise.all(invocation.tasks.map(async task => ({ ...task,
              prompt: await readScreenplayAgentPrompt({ sharedAssetsRoot: BUNDLED_SCREENPLAY_PROMPT_ROOT, task: 'candidate', category: task.category }) })));
            await save(join(caseRoot, `parent-input-round-${invocation.semanticReworkRound}-${Date.now()}.json`), { ...invocation, tasks, prompt: parentPrompt });
            return ports.runEpisodeSession({ ...invocation, tasks, prompt: parentPrompt,
              recordSession: async session => {
                await invocation.recordSession(session); await save(join(caseRoot, 'native-session.json'), session);
                for (const value of manifest.invocations.filter(item => item.caseId === fixture.caseId)) {
                  const child = session.children.find(item => item.threadId === value.threadId);
                  const turn = (child?.turns ?? session.turns).find(item => item.threadId === value.threadId && item.turnId === value.turnId);
                  value.role = child ? 'child' : 'parent'; value.parentThreadId = child?.parentThreadId ?? null;
                  value.agentPath = child?.agentPath ?? '/root'; value.state = turn?.status === 'completed' ? 'completed' : turn?.status === 'failed' ? 'failure' : 'dispatched';
                }
                await persist();
              } });
          } });
        const state = await readEpisodeExtractionState(projectRoot, 1, fixture.document);
        await save(join(caseRoot, 'result.json'), result); await save(join(caseRoot, 'extraction-state.json'), state);
        const categories = result.candidates?.map(candidate => candidate.category) ?? [];
        const names = result.candidates?.map(candidate => candidate.entity.name) ?? [];
        entry.semantic = { passed: result.status === 'succeeded' && result.checkpoints.length === 4 && state.session.children.length >= 4
          && fixture.expected.requiredCategories.every(category => categories.includes(category))
          && fixture.expected.requiredEntityNames.every(name => names.some(actual => actual.includes(name))),
          categories, names, nativeChildren: state.session.children.length, checkpoints: result.checkpoints?.map(checkpoint => checkpoint.category),
          limitation: 'One authored episode with genuine native parent/children and host validation; does not prove long-script production recall.' };
        entry.status = entry.semantic.passed ? 'passed' : 'semantic_failure';
        await save(join(caseRoot, 'semantic.json'), entry.semantic);
      } catch (error) { entry.status = 'execution_failure'; entry.error = safeError(error); }
      entry.completedAt = new Date().toISOString(); manifest.status = entry.status; await persist();
    }
    await save(join(output, 'usage-notifications.json'), usageEvents);
    if (manifest.cases.every(entry => entry.status === 'passed')) manifest.status = 'passed';
  } catch (error) { manifest.status = 'harness_failure'; manifest.error = safeError(error); }
  finally {
    unsubscribe?.();
    client?.close('isolated acceptance run finished');
    if (!client && child && child.exitCode === null) child.kill();
    await unlink(auth).catch(error => { if (error.code !== 'ENOENT') throw error; });
    manifest.authCopyRemoved = true;
    manifest.completedAt = new Date().toISOString();
    await persist();
    const report = buildAnalysisReport({ documents: [{ path: manifestPath, value: manifest, explicit: true }],
      sessionFiles: await sessionFiles(join(codexHome, 'sessions')), runFence: manifest.runFence,
      encoderComparisons: selected.map(fixture => compareFrozenCandidateEncoders(fixture.episodeCandidateResults, { snapshot: fixture.snapshot, label: fixture.caseId })) });
    manifest.usage = report.usage; await persist(); await save(join(output, 'analysis-report.json'), report);
  }
  return manifest;
}

export async function runLiveRecallCli(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 2) {
    if (!['--output', '--cases', '--native-episode'].includes(argv[index]) || !argv[index + 1]) throw new Error('Usage: node tools/verify-screenplay-recall-live.mjs --output <new-dir> [--cases <comma-list|none>] [--native-episode true]');
    options[argv[index].slice(2)] = argv[index + 1];
  }
  return runLiveRecallAcceptance({ output: options.output, caseIds: options.cases === 'none' ? [] : options.cases?.split(',') ?? ['scar_alias'], nativeEpisode: options['native-episode'] === 'true' });
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runLiveRecallCli(process.argv.slice(2)).then(result => {
    process.stdout.write(`${JSON.stringify({ status: result.status, cases: result.cases.map(({ caseId, status }) => ({ caseId, status })), usage: result.usage })}\n`);
    if (result.status !== 'passed') process.exitCode = 1;
  }).catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
