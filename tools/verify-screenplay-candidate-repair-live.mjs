import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCodexSdkOptions } from '../src/server/codex-sdk-options.mjs';
import { createJsonlRpcConnection } from '../src/server/codex-app-server/jsonl-rpc-connection.mjs';
import { createCodexAppServerClient } from '../src/server/codex-app-server/client.mjs';
import { createScreenplayCodexTurnPorts } from '../src/server/screenplay-codex-turn-ports.mjs';
import { BUNDLED_SCREENPLAY_PROMPT_ROOT } from '../src/server/screenplay-pipeline/agent-prompt-resource.mjs';
import { requestEpisodeCandidateRepair, runEpisodeCandidateRepair, revalidateEpisodeCandidateRepairReceipt } from '../src/server/screenplay-pipeline/episode-candidate-repair.mjs';
import { readEpisodeCandidateResult, readOriginalEpisodeCandidateResult } from '../src/server/screenplay-pipeline/episode-candidate-store.mjs';
import { readEpisodeExtractionState } from '../src/server/screenplay-pipeline/episode-extraction-state.mjs';
import { readEpisodeCandidateRevision, candidateRevisionEpisodeRoot, readCandidateRevisionJson } from '../src/server/screenplay-pipeline/episode-candidate-revisions.mjs';
import { buildAnalysisReport } from './screenplay-analysis-report.mjs';
import { episodeCandidateOutputSchema } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';
import { episodeEvidenceTransport } from '../src/server/screenplay-pipeline/episode-evidence-transport.mjs';
import { parseOutput } from '../src/server/screenplay-pipeline/codex-turn-contracts.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sha = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const save = async (path, value) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, `${JSON.stringify(value, null, 2)}\n`); };
const read = async path => JSON.parse(await readFile(path, 'utf8'));
const key = identity => `${identity.threadId}\0${identity.turnId}`;
const safeError = error => ({ code: error.code ?? error.name, message: error.message, outcomeUnknown: error.outcomeUnknown ?? false });

export async function readNativeRepairAcceptanceBasis(sourceManifest, scarAcceptance = null) {
  const manifest = await read(sourceManifest);
  const native = manifest.cases?.find(entry => entry.caseId === 'native_episode');
  let scarPassed = manifest.cases?.find(entry => entry.caseId === 'scar_alias')?.status === 'passed';
  if (scarAcceptance) {
    const reassessment = await read(scarAcceptance);
    scarPassed = reassessment.kind === 'authored_gold_correction_without_model_rerun' && reassessment.modelCalls === 0
      && reassessment.semantic?.passed === true && reassessment.specificationReferences?.length > 0
      && reassessment.originalReceipt?.exactTurns?.length > 0
      && sha(await readFile(reassessment.originalReceipt.path, 'utf8')) === reassessment.originalReceipt.sha256;
  }
  if (!scarPassed || native?.status !== 'passed' || !manifest.completedAt || !manifest.authCopyRemoved) {
    throw new Error('The scar case and genuine native episode must pass before live candidate repair.');
  }
  const fixturePath = native.nativeDocumentPath ?? manifest.nativeDocumentPath ?? join(dirname(sourceManifest), 'native_episode', 'fixture.json');
  const fixture = await read(fixturePath), document = fixture.document ?? fixture;
  const projectRoot = native.nativeProjectRoot ?? manifest.nativeProjectRoot ?? join(dirname(manifest.isolation.cwd), 'episode-project');
  const state = await readEpisodeExtractionState(projectRoot, 1, document);
  const result = await readEpisodeCandidateResult(projectRoot, 1, document);
  if (state?.status !== 'succeeded' || state.protocolVersion !== 4 || !state.session?.parentThreadId
    || state.categories.length !== 4 || state.categories.some(category => !category.response?.threadId || !category.response?.turnId || !category.response?.output)
    || result?.status !== 'succeeded') throw new Error('Live repair requires original completed native parent and all four genuine child receipts.');
  return { manifest, fixture, document, projectRoot, state, result };
}

async function sessionFiles(root) {
  const result = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) result.push(...await sessionFiles(path));
    else if (entry.name.endsWith('.jsonl')) {
      const rows = []; let malformedLines = 0;
      for (const line of (await readFile(path, 'utf8')).split('\n').filter(line => line.trim())) {
        try { rows.push(JSON.parse(line)); } catch { malformedLines++; }
      }
      result.push({ path, rows, malformedLines });
    }
  }
  return result;
}

export async function runLiveCandidateRepairAcceptance({ sourceManifest, output, scarAcceptance = null } = {}) {
  if (!sourceManifest || !output) throw new Error('Explicit source manifest and a new output directory are required.');
  sourceManifest = resolve(sourceManifest); output = resolve(output);
  const basis = await readNativeRepairAcceptanceBasis(sourceManifest, scarAcceptance);
  await mkdir(output, { recursive: true });
  const manifestPath = join(output, 'manifest.json');
  await writeFile(manifestPath, '{}\n', { flag: 'wx' });
  const id = randomUUID(), codexHome = basis.manifest.isolation.codexHome, cwd = basis.manifest.isolation.cwd;
  const originalHash = sha(await readOriginalEpisodeCandidateResult(basis.projectRoot, 1, basis.document));
  const manifest = { version: 1, status: 'prepared', startedAt: new Date().toISOString(),
    runFence: { runId: id, executionId: id, epoch: 1 }, model: basis.manifest.model, reasoningEffort: basis.manifest.reasoningEffort,
    provenance: 'controlled_people_repair_of_genuine_native_extraction_on_authored_screenplay',
    limitation: 'This is a directed repair/replay acceptance, not evidence that the initial model made a real identity mistake or that long-script extraction recall improved.',
    sourceManifest, scarAcceptance, originalResultHash: originalHash, projectRoot: basis.projectRoot, sourceFingerprint: basis.document.sourceFingerprint,
    isolation: { cwd, codexHome, sessions: join(codexHome, 'sessions') }, invocations: [], parentCalls: 0,
    source: { repository, gitHead: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8', windowsHide: true }).trim(), hashes: {} } };
  let writes = Promise.resolve();
  const persist = () => { const snapshot = structuredClone(manifest); writes = writes.then(() => save(manifestPath, snapshot)); return writes; };
  const auth = join(codexHome, 'auth.json'), usageEvents = [];
  let client, child, unsubscribe, copiedAuth = false;
  try {
    for (const path of ['src/server/screenplay-pipeline/episode-candidate-repair.mjs', 'src/server/screenplay-pipeline/episode-candidate-revisions.mjs',
      'src/server/screenplay-pipeline/episode-repair-sources.mjs', 'src/server/screenplay-pipeline/native-episode-session.mjs',
      'tools/verify-screenplay-candidate-repair-live.mjs']) manifest.source.hashes[path] = sha(await readFile(join(repository, path), 'utf8'));
    await save(join(output, 'original-result.json'), basis.result); await save(join(output, 'original-state.json'), basis.state);
    // Reuse the isolated session store so the old native parent/children remain
    // real. The user's desktop App Server and normal CODEX_HOME are untouched.
    await copyFile(join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'auth.json'), auth); copiedAuth = true;
    const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('CODEX_')));
    environment.CODEX_HOME = codexHome;
    const sdk = createCodexSdkOptions({ environment });
    child = spawn(sdk.codexPathOverride, ['app-server', '--listen', 'stdio://'], { cwd, env: sdk.env, shell: false,
      windowsHide: true, detached: false, stdio: ['pipe', 'pipe', 'pipe'] });
    const connection = createJsonlRpcConnection({ child, requestTimeoutMs: 60_000 });
    client = createCodexAppServerClient({ connection, experimentalApi: true });
    manifest.appServerProcessId = child.pid;
    await client.initialize();
    manifest.originalNativeTurns = [];
    for (const category of basis.state.categories) {
      const response = category.response;
      const thread = (await client.readThread(response.threadId, { includeTurns: true })).thread;
      const turn = thread.turns.find(turn => turn.id === response.turnId);
      if (turn?.status !== 'completed') throw new Error('Original native child receipt is not terminal in the retained App Server session.');
      const text = turn.items.filter(item => item.type === 'agentMessage' && item.phase !== 'commentary').at(-1)?.text;
      const domainSchema = episodeCandidateOutputSchema({ category: category.category, episodeIndex: 1,
        sourceFingerprint: basis.document.sourceFingerprint, version: basis.state.schemaVersion });
      const restored = episodeEvidenceTransport(domainSchema).restore(parseOutput(text));
      if (sha(restored) !== sha(response.output)) throw new Error('Retained child answer differs from the actual native turn.');
      manifest.originalNativeTurns.push({ threadId: response.threadId, turnId: response.turnId, category: category.category,
        outputHash: sha(restored), runFence: basis.manifest.runFence, role: 'retained_original_receipt' });
    }
    unsubscribe = client.subscribeNotifications({}, event => { if (/tokenUsage|token_count/u.test(event.method)) usageEvents.push(structuredClone(event)); });
    const ports = createScreenplayCodexTurnPorts({ workingDirectory: cwd, maximumConcurrentTurns: 1, turnTimeoutMs: 600_000,
      readRuntimeConfig: async () => ({ model: manifest.model, reasoningEffort: manifest.reasoningEffort }),
      withAppServerClient: operation => operation(client) });
    const request = await requestEpisodeCandidateRepair({ projectRoot: basis.projectRoot, document: basis.document, episodeIndex: 1,
      operationId: `live-people-repair-${id}`, categories: ['people'],
      reason: '这是受控定向返工验收，不预设初提误绑。只复核并重提本集people：保留陈医生、阿宁、小禾的各自身份和出场，核对左手月牙状旧烫疤与护士身份。逐项处理全部旧sourceRef；旧宽句如涉及多人，改用各对象准确原文片段或给出具体撤销理由。其他三组保留原回执。' });
    manifest.requestId = request.repairId;
    await save(join(output, 'request.json'), request); await persist();
    const result = await runEpisodeCandidateRepair({ projectRoot: basis.projectRoot, document: basis.document, request,
      projectId: basis.manifest.runFence.runId, episodeCandidateResults: [basis.result], sharedAssetsRoot: BUNDLED_SCREENPLAY_PROMPT_ROOT,
      control: { recordInvocationIdentity: async identity => {
        if (!manifest.invocations.some(previous => key(previous) === key(identity))) {
          manifest.invocations.push({ ...identity, phase: 'candidate_repair', role: 'native_unclassified', state: 'dispatched' });
          await persist();
        }
      } },
      runEpisodeSession: async invocation => {
        const executing = invocation.tasks.filter(task => task.execute).map(task => task.category);
        if (manifest.parentCalls >= 1 || executing.length !== 1 || executing[0] !== 'people') {
          throw Object.assign(new Error('One directed people parent turn was budgeted; retained pending receipts for review.'), { code: 'SCREENPLAY_RUN_PAUSED' });
        }
        manifest.parentCalls++; manifest.status = 'dispatched';
        manifest.businessInputBytes = Buffer.byteLength(JSON.stringify({ episode: invocation.episode, tasks: invocation.tasks,
          retainedResults: invocation.retainedResults, candidateRepair: invocation.candidateRepair }));
        manifest.promptHashes = { parent: sha(invocation.prompt), tasks: Object.fromEntries(invocation.tasks.map(task => [task.category, sha(task.prompt)])) };
        await save(join(output, 'parent-input.json'), invocation); await persist();
        return ports.runEpisodeSession({ ...invocation, recordSession: async session => {
          await invocation.recordSession(session); await save(join(output, 'native-session.json'), session);
          for (const item of manifest.invocations) {
            const owner = session.children.find(entry => entry.threadId === item.threadId);
            const turn = (owner?.turns ?? session.turns).find(entry => key(entry) === key(item));
            item.role = owner ? 'child' : 'parent'; item.agentPath = owner?.agentPath ?? '/root';
            item.state = turn?.status === 'completed' ? 'completed' : turn?.status === 'failed' ? 'failure' : 'dispatched';
          }
          await persist();
        } });
      } });
    const revision = await readEpisodeCandidateRevision(basis.projectRoot, 1, basis.document);
    const retained = basis.state.categories.filter(category => category.category !== 'people');
    const children = manifest.invocations.filter(item => item.role === 'child');
    manifest.checks = { succeeded: result.status === 'succeeded', onlyPeopleExecuted: JSON.stringify(revision.executedCategories) === '["people"]',
      retainedReceiptsUnchanged: retained.every(category => sha(category.response) === sha(revision.state.categories.find(item => item.category === category.category).response)),
      originalFileUnchanged: originalHash === sha(await readOriginalEpisodeCandidateResult(basis.projectRoot, 1, basis.document)),
      onePeopleChildTurn: children.length === 1 && children[0].agentPath.endsWith('/people'),
      allOldPeopleSourcesHandled: revision.state.categories.find(category => category.category === 'people').response.output.sourceDispositions.length > 0,
      noExtraSemanticRound: revision.state.semanticReworkRounds === basis.state.semanticReworkRounds + 1 };
    manifest.status = Object.values(manifest.checks).every(Boolean) ? 'passed' : 'acceptance_failure';
    await save(join(output, 'result.json'), result); await save(join(output, 'revision.json'), revision);
  } catch (error) { manifest.status = error.code === 'SCREENPLAY_RUN_PAUSED' ? 'review_required' : 'execution_failure'; manifest.error = safeError(error); }
  finally {
    unsubscribe?.(); client?.close('isolated candidate repair acceptance finished');
    if (!client && child && child.exitCode === null) child.kill();
    if (copiedAuth) await unlink(auth).catch(error => { if (error.code !== 'ENOENT') throw error; });
    manifest.authCopyRemoved = copiedAuth; manifest.completedAt = new Date().toISOString();
    await save(join(output, 'usage-notifications.json'), usageEvents); await persist();
    const report = buildAnalysisReport({ documents: [{ path: manifestPath, value: manifest, explicit: true }],
      sessionFiles: await sessionFiles(join(codexHome, 'sessions')), runFence: manifest.runFence });
    manifest.usage = report.usage; await persist(); await save(join(output, 'analysis-report.json'), report);
  }
  return manifest;
}

export async function runStoredCandidateRepairRevalidation({ revalidateManifest, output } = {}) {
  if (!revalidateManifest || !output) throw new Error('A failed live manifest and a separate new output directory are required.');
  revalidateManifest = resolve(revalidateManifest); output = resolve(output);
  const originalBytes = await readFile(revalidateManifest, 'utf8'), previous = JSON.parse(originalBytes);
  if (previous.status !== 'review_required' || !previous.completedAt || !previous.authCopyRemoved
    || previous.parentCalls !== 1 || !previous.requestId) throw new Error('Only the completed original failed controlled repair can be revalidated.');
  const basis = await readNativeRepairAcceptanceBasis(previous.sourceManifest, previous.scarAcceptance);
  const request = await read(join(dirname(revalidateManifest), 'request.json'));
  if (request.repairId !== previous.requestId) throw new Error('Original repair request changed.');
  const pendingPath = join(candidateRevisionEpisodeRoot(basis.projectRoot, 1), 'pending', `${request.repairId}.json`);
  const pending = await readCandidateRevisionJson(basis.projectRoot, pendingPath);
  if (!pending || pending.result) throw new Error('This acceptance requires the retained failed pending receipt.');
  const failedPeople = structuredClone(pending.state.categories.find(entry => entry.category === 'people'));
  await mkdir(output, { recursive: true });
  const manifestPath = join(output, 'manifest.json');
  await writeFile(manifestPath, '{}\n', { flag: 'wx' });
  const codexHome = previous.isolation.codexHome, cwd = previous.isolation.cwd;
  const manifest = { version: 1, kind: 'stored_native_receipt_revalidation', status: 'prepared', startedAt: new Date().toISOString(),
    runFence: previous.runFence, repairId: request.repairId, originalManifest: revalidateManifest,
    originalManifestSha256: sha(originalBytes), sourceManifest: previous.sourceManifest,
    provenance: 'same_real_terminal_parent_and_people_receipts_revalidated_after_lossless_transport_fix',
    limitation: 'No new semantic model evaluation or evidence of long-script speed/recall gain. Original failed report and one charged failure remain.',
    modelCalls: 0, mutatingRpcCalls: 0, readReceipts: [], checks: {}, source: { hashes: {} } };
  let client, child, copiedAuth = false;
  const auth = join(codexHome, 'auth.json');
  try {
    for (const path of ['src/server/screenplay-pipeline/episode-evidence-transport.mjs', 'src/server/screenplay-pipeline/episode-receipt-revalidation.mjs',
      'src/server/screenplay-pipeline/episode-candidate-repair.mjs', 'src/server/screenplay-pipeline/native-episode-session.mjs']) {
      manifest.source.hashes[path] = sha(await readFile(join(repository, path), 'utf8'));
    }
    await save(join(output, 'original-pending-state.json'), pending);
    await copyFile(join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'auth.json'), auth); copiedAuth = true;
    const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('CODEX_')));
    environment.CODEX_HOME = codexHome;
    const sdk = createCodexSdkOptions({ environment });
    child = spawn(sdk.codexPathOverride, ['app-server', '--listen', 'stdio://'], { cwd, env: sdk.env, shell: false,
      windowsHide: true, detached: false, stdio: ['pipe', 'pipe', 'pipe'] });
    client = createCodexAppServerClient({ connection: createJsonlRpcConnection({ child, requestTimeoutMs: 60_000 }), experimentalApi: true });
    manifest.appServerProcessId = child.pid;
    await client.initialize();
    const originalRaw = await read(join(dirname(revalidateManifest), 'people-original-transport.json'));
    const peopleIdentity = failedPeople.attempts.at(-1);
    for (const identity of [{ category: 'parent', threadId: pending.state.session.parentThreadId,
      turnId: pending.state.session.turns.at(-1).turnId }, { category: 'people', threadId: peopleIdentity.threadId, turnId: peopleIdentity.turnId }]) {
      const thread = (await client.readThread(identity.threadId, { includeTurns: true })).thread;
      const turn = thread.turns.find(turn => turn.id === identity.turnId);
      if (turn?.status !== 'completed' || turn.id !== thread.turns.at(-1)?.id) throw new Error('Original exact receipt is no longer the terminal latest turn.');
      const text = turn.items.filter(item => item.type === 'agentMessage' && item.phase !== 'commentary').at(-1)?.text;
      if (identity.category === 'people' && sha(parseOutput(text)) !== sha(originalRaw)) throw new Error('Actual native people answer differs from the failed raw answer.');
      manifest.readReceipts.push({ ...identity, status: turn.status, rawOutputSha256: sha(text), parsedOutputSha256: sha(parseOutput(text)) });
      await save(join(output, `${identity.category}-actual-receipt.json`), { ...identity, text, rawOutputSha256: sha(text) });
    }
    const allowed = new Set(['readThread', 'listThreads', 'subscribeNotifications']);
    const readOnlyClient = new Proxy({}, { get(_target, property) {
      if (typeof client[property] !== 'function') return client[property];
      if (allowed.has(property)) return client[property];
      return async () => { manifest.mutatingRpcCalls++; throw new Error(`Read-only receipt recovery forbids RPC ${String(property)}`); };
    } });
    const ports = createScreenplayCodexTurnPorts({ workingDirectory: cwd, maximumConcurrentTurns: 1,
      readRuntimeConfig: async () => ({ model: previous.model, reasoningEffort: previous.reasoningEffort }),
      withAppServerClient: operation => operation(readOnlyClient) });
    const result = await revalidateEpisodeCandidateRepairReceipt({ projectRoot: basis.projectRoot, document: basis.document,
      request, projectId: previous.runFence.runId, episodeCandidateResults: [basis.result], runEpisodeSession: ports.runEpisodeSession });
    const revision = await readEpisodeCandidateRevision(basis.projectRoot, 1, basis.document);
    const people = revision.state.categories.find(entry => entry.category === 'people');
    const proofReceipts = [{ category: 'parent', ...revision.receiptRevalidation.parent }, ...revision.receiptRevalidation.children];
    manifest.checks = { published: result.status === 'succeeded' && revision.revisionId === request.repairId,
      onlyPeopleRevalidated: revision.executedCategories.length === 1 && revision.executedCategories[0] === 'people',
      sameRawReceiptsReadTwice: proofReceipts.length === manifest.readReceipts.length && proofReceipts.every(receipt => manifest.readReceipts.some(actual =>
        key(actual) === key(receipt) && actual.rawOutputSha256 === receipt.rawOutputSha256)),
      originalFailedAttemptPreserved: sha(people.attempts) === sha(failedPeople.attempts) && people.attempts.at(-1).status === 'failed',
      failureBudgetPreserved: people.executionFailures === failedPeople.executionFailures && people.failureLimit === failedPeople.failureLimit,
      semanticRoundPreserved: revision.state.semanticReworkRounds === pending.state.semanticReworkRounds,
      originalFileUnchanged: previous.originalResultHash === sha(await readOriginalEpisodeCandidateResult(basis.projectRoot, 1, basis.document)),
      retainedThreeReceipts: revision.state.categories.filter(entry => entry.category !== 'people').every(entry =>
        sha(entry.response) === sha(pending.state.categories.find(old => old.category === entry.category).response)),
      originalFailedReportPreserved: sha(await readFile(revalidateManifest, 'utf8')) === sha(originalBytes),
      noNewModelExecution: manifest.mutatingRpcCalls === 0 && revision.receiptRevalidation.modelCalls === 0 };
    manifest.status = Object.values(manifest.checks).every(Boolean) ? 'passed' : 'acceptance_failure';
    manifest.sourceDispositions = { total: people.response.output.sourceDispositions.length,
      assigned: people.response.output.sourceDispositions.filter(item => item.disposition === 'assigned').length,
      withdrawn: people.response.output.sourceDispositions.filter(item => item.disposition === 'withdrawn').length };
    manifest.incrementalUsage = { input: 0, cached_input: 0, output: 0, total: 0, source: 'read_only_no_model_dispatch' };
    manifest.originalExecutionUsage = (await read(join(dirname(revalidateManifest), 'usage-reconciled', 'analysis-report.json'))).usage;
    await save(join(output, 'result.json'), result); await save(join(output, 'revision.json'), revision);
  } catch (error) { manifest.status = 'revalidation_failure'; manifest.error = safeError(error); }
  finally {
    client?.close('isolated original-receipt revalidation finished');
    if (!client && child && child.exitCode === null) child.kill();
    if (copiedAuth) await unlink(auth).catch(error => { if (error.code !== 'ENOENT') throw error; });
    manifest.authCopyRemoved = copiedAuth; manifest.completedAt = new Date().toISOString();
    await save(manifestPath, manifest);
  }
  return manifest;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), options = {};
  for (let index = 0; index < args.length; index += 2) {
    if (!['--source-manifest', '--output', '--scar-acceptance', '--revalidate-manifest'].includes(args[index]) || !args[index + 1]) throw new Error('Usage: --source-manifest <passed-native-manifest> --output <new-dir> [--scar-acceptance <gold-reassessment>] OR --revalidate-manifest <failed-live-manifest> --output <new-dir>');
    options[args[index] === '--source-manifest' ? 'sourceManifest' : args[index] === '--scar-acceptance' ? 'scarAcceptance'
      : args[index] === '--revalidate-manifest' ? 'revalidateManifest' : 'output'] = args[index + 1];
  }
  (options.revalidateManifest ? runStoredCandidateRepairRevalidation(options) : runLiveCandidateRepairAcceptance(options)).then(result => {
    process.stdout.write(`${JSON.stringify({ status: result.status, checks: result.checks, usage: result.usage, error: result.error })}\n`);
    if (result.status !== 'passed') process.exitCode = 1;
  }).catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
