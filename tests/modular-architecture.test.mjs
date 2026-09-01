import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relativePath) => readFile(path.join(root, relativePath), 'utf8');
const sourceExtensions = new Set(['.cs', '.js', '.mjs', '.ps1', '.py', '.ts', '.tsx']);
const generatedDirectoryNames = new Set([
  '.git', '.pytest_cache', '__pycache__', 'bin', 'dist', 'node_modules', 'obj'
]);

const countLines = (source) => {
  const normalized = source.replace(/\r\n?/gu, '\n');
  return normalized.endsWith('\n')
    ? normalized.slice(0, -1).split('\n').length
    : normalized.split('\n').length;
};

async function sourceFiles(relativeDirectory) {
  const directory = path.join(root, relativeDirectory);
  const entries = await readdir(directory, { withFileTypes: true });
  const result = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const relativePath = path.join(relativeDirectory, entry.name).replaceAll('\\', '/');
    if (entry.isDirectory() && !generatedDirectoryNames.has(entry.name)) {
      result.push(...await sourceFiles(relativePath));
    }
    else if (sourceExtensions.has(path.extname(entry.name))) result.push(relativePath);
  }
  return result;
}

test('source modules stay below the reviewable implementation ceiling', async () => {
  // Historical monoliths are frozen at the committed pre-2.0 baseline. They
  // cannot grow while they are decomposed, and every new module must satisfy
  // the general ceiling immediately.
  const stagedCeilings = new Map([
    ['src/server/builtin-batch-service.mjs', 1182],
    ['src/server/builtin-generation-supervisor.mjs', 760],
    ['src/server/codex-app-server/image-generation-evidence.mjs', 1680],
    ['src/server/codex-app-server/jsonl-rpc-connection.mjs', 644],
    ['src/server/codex-imagegen-handoff/contracts.mjs', 649],
    ['src/server/imagegen-global-scheduler.mjs', 3614],
    ['src/server/imagegen-invocation-receipt-store.mjs', 1314],
    ['src/server/imagegen-production-coordinator.mjs', 2446],
    ['src/server/imagegen-production-grant-controller.mjs', 661],
    ['src/server/imagegen-production-lane-ports.mjs', 923],
    ['src/server/imagegen-production-runtime.mjs', 911],
    ['src/server/imagegen-project-claim-journal.mjs', 2047],
    ['src/server/imagegen-recovery/persistence-recovery-kernel.mjs', 1360],
    ['src/server/managed-codex-thread-lifecycle.mjs', 1327],
    ['src/server/managed-codex-workspace.mjs', 981],
    ['src/server/prompt-branch-classification/app-server-attempt.mjs', 1254],
    ['src/server/prompt-branch-classification/app-server-runner.mjs', 710],
    ['src/server/prompt-branch-classification/attempt-store.mjs', 892],
    ['src/server/prompt-branch-classification.mjs', 616],
    ['src/server/server-services.mjs', 665],
    ['engine/scripts/lib/image-job/pooled-worker-settlement.mjs', 850],
    ['engine/scripts/lib/image-revision/pooled-worker-settlement.mjs', 705],
    ['engine/scripts/lib/image-revision/receipt-contracts.mjs', 750],
    ['engine/scripts/lib/imagegen-prompt-evidence.mjs', 573],
    ['engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs', 558],
    ['engine/scripts/pipeline/build_image_queue.mjs', 896],
    ['desktop/PromptStudio.Desktop/CodexDesktopCliDiscovery.cs', 596]
  ]);
  const paths = [
    ...await sourceFiles('src'),
    ...await sourceFiles('engine/scripts'),
    ...await sourceFiles('desktop')
  ];
  const oversized = [];
  for (const relativePath of paths) {
    const lines = countLines(await read(relativePath));
    const ceiling = stagedCeilings.get(relativePath) ?? 550;
    if (lines > ceiling) oversized.push(`${relativePath} (${lines} > ${ceiling})`);
  }
  assert.deepEqual(
    oversized,
    [],
    `new modules must stay below 550 lines and staged monoliths cannot grow: ${oversized.join(', ')}`
  );
});

test('asset evidence compiler hotspots cannot grow during staged decomposition', async () => {
  const paths = (await sourceFiles('engine/asset_evidence_compiler'))
    .filter((relativePath) => !relativePath.includes('/tests/'));
  const stagedCeilings = new Map([
    ['engine/asset_evidence_compiler/project_pipeline.py', 1700],
  ]);
  const oversized = [];
  for (const relativePath of paths) {
    const ceiling = stagedCeilings.get(relativePath) ?? 900;
    const lines = countLines(await read(relativePath));
    if (lines > ceiling) oversized.push(`${relativePath} (${lines} > ${ceiling})`);
  }
  assert.deepEqual(
    oversized,
    [],
    `asset compiler modules must be decomposed before growing further: ${oversized.join(', ')}`
  );
});

test('public entries and compatibility facades remain thin', async () => {
  const ceilings = new Map([
    ['src/ui/App.tsx', 10],
    ['src/ui/features/workbench/workbench-app.tsx', 500],
    ['src/server/server.mjs', 360],
    ['src/server/software-workspace.mjs', 400],
    ['engine/scripts/lib/prompt_catalog.mjs', 60],
    ['engine/scripts/lib/pipeline_runtime.mjs', 120],
    ['engine/scripts/lib/pipeline_protocol.py', 60],
    ['engine/scripts/lib/api_batch/queue_runtime.py', 300],
    ['engine/scripts/lib/pending_asset_resolution.py', 320],
    ['engine/scripts/pipeline/resolve_pending_asset.py', 100],
    ['engine/scripts/pipeline/validate_asset_records.py', 400],
    ['engine/scripts/commands/start_api_batch.ps1', 180],
    ['engine/scripts/commands/lib/api-batch-dialog.ps1', 450],
    ['desktop/PromptStudio.Desktop/MainWindow.cs', 220],
    ['desktop/PromptStudio.Desktop/DesktopRpcBridge.cs', 220]
  ]);
  for (const [relativePath, ceiling] of ceilings) {
    const lines = countLines(await read(relativePath));
    assert.ok(lines <= ceiling, `${relativePath} grew to ${lines} lines (ceiling: ${ceiling})`);
  }
});

test('active coordinators keep extension headroom below the general ceiling', async () => {
  const ceilings = new Map([
    ['src/server/gallery-revision-supervisor.mjs', 480],
    ['src/server/gallery-service.mjs', 480],
    ['src/ui/features/gallery/use-gallery.ts', 480],
    ['src/ui/services/gallery-adapter.mjs', 480],
    ['engine/scripts/lib/image-revision/pooled-worker.mjs', 480],
    ['engine/scripts/pipeline/asset_visual_specs.py', 480],
    ['engine/scripts/lib/api_batch/item_runner.py', 480],
    ['engine/scripts/pipeline/batch_generate_images.py', 480]
  ]);
  for (const [relativePath, ceiling] of ceilings) {
    const lines = countLines(await read(relativePath));
    assert.ok(
      lines <= ceiling,
      `${relativePath} lost its refactoring headroom at ${lines} lines (ceiling: ${ceiling})`
    );
  }
});

test('domain partitions do not depend back on their configured facades', async () => {
  const forbiddenImports = new Map([
    ['engine/scripts/lib/api_batch/queue_validation.py', /api_batch\.queue_runtime/u],
    ['engine/scripts/lib/api_batch/queue_freshness.py', /api_batch\.queue_runtime/u],
    ['engine/scripts/lib/api_batch/item_state.py', /api_batch\.item_runner/u],
    ['engine/scripts/lib/pending_asset_contracts.py', /pending_asset_resolution/u],
    ['engine/scripts/lib/pending_asset_identity.py', /pending_asset_resolution/u],
    ['engine/scripts/lib/pending_asset_episode.py', /pending_asset_resolution/u],
    ['src/server/software-workspace/runtime-materialization.mjs', /software-workspace\.mjs/u],
    ['src/server/gallery/revision-supervisor-state.mjs', /gallery-revision-supervisor\.mjs/u],
    ['src/server/gallery/service-contracts.mjs', /gallery-service\.mjs/u],
    ['src/server/gallery/service-read-operations.mjs', /gallery-service\.mjs/u],
    ['src/ui/features/gallery/use-gallery-asset-pages.ts', /use-gallery(?:\.ts)?["']/u],
    ['src/ui/features/gallery/use-gallery-image-details.ts', /use-gallery(?:\.ts)?["']/u],
    ['src/ui/features/gallery/use-gallery-version-pages.ts', /use-gallery(?:\.ts)?["']/u],
    ['src/ui/services/gallery-adapter-dto.mjs', /gallery-adapter\.mjs/u],
    ['src/ui/services/project-workspace-pipeline-contracts.mjs', /(?:project-workspace-contracts|from\s+["'][^"']*\/server\/)/u],
    ['engine/scripts/lib/asset_visual_spec_runtime.py', /asset_visual_specs/u],
    ['engine/scripts/lib/api_batch/item_transitions.py', /api_batch\.item_runner/u],
    ['engine/scripts/lib/api_batch/batch_workflow.py', /batch_generate_images/u],
    ['src/ui/features/workbench/workbench-shell.tsx', /workbench-app/u],
    ['src/ui/features/workbench/workbench-view-model.ts', /workbench-app/u]
  ]);
  for (const [relativePath, forbidden] of forbiddenImports) {
    assert.doesNotMatch(await read(relativePath), forbidden, `${relativePath} reverses its dependency direction`);
  }
});

test('gallery UI remains independent from the workbench feature', async () => {
  const violations = [];
  for (const relativePath of await sourceFiles('src/ui/features/gallery')) {
    if (/@\/features\/workbench\//u.test(await read(relativePath))) violations.push(relativePath);
  }
  assert.deepEqual(
    violations,
    [],
    `gallery feature imports workbench implementation details: ${violations.join(', ')}`
  );
});

test('removed conversational agent surface remains absent from production code and docs', async () => {
  const paths = [
    ...await sourceFiles('src'),
    'engine/scripts/lib/project_storage_layout.json',
    'README.md',
    'docs/DESKTOP-BRIDGE.md',
    'docs/MODULARIZATION-AUDIT.md',
    'docs/PROJECT-STRUCTURE.md'
  ];
  const forbidden = /agent-chat|agentChat|AgentChat|AGENT_CHAT|Agent 对话|Agent 操作建议/iu;
  const violations = [];
  for (const relativePath of paths) {
    if (forbidden.test(await read(relativePath))) violations.push(relativePath);
  }
  assert.deepEqual(
    violations,
    [],
    `removed conversational agent feature resurfaced in: ${violations.join(', ')}`
  );
});

test('Prompt Studio and Generation keep one-way feature boundaries', async () => {
  const generationViolations = [];
  for (const relativePath of await sourceFiles('src/ui/features/generation')) {
    const source = await read(relativePath);
    if (/(?:@\/features\/|\.\.?\/[^"']*)prompt-studio\//u.test(source)
      || /(?:@\/features\/|\.\.?\/[^"']*)workbench\//u.test(source)) {
      generationViolations.push(relativePath);
    }
  }
  assert.deepEqual(
    generationViolations,
    [],
    `generation imports Prompt Studio or Workbench implementation details: ${generationViolations.join(', ')}`
  );

  const promptWorkbenchViolations = [];
  for (const relativePath of await sourceFiles('src/ui/features/prompt-studio')) {
    if (/@\/features\/workbench\//u.test(await read(relativePath))) {
      promptWorkbenchViolations.push(relativePath);
    }
  }
  assert.deepEqual(
    promptWorkbenchViolations,
    [],
    `Prompt Studio imports Workbench implementation details: ${promptWorkbenchViolations.join(', ')}`
  );

  const promptGenerationImports = [];
  for (const relativePath of await sourceFiles('src/ui/features/prompt-studio')) {
    if (/@\/features\/generation\//u.test(await read(relativePath))) promptGenerationImports.push(relativePath);
  }
  assert.deepEqual(promptGenerationImports.sort(), [
    'src/ui/features/prompt-studio/generation-prompt-source.ts'
  ]);

  const reversedPromptImports = [];
  for (const domain of ['fields', 'presets', 'routes', 'templates', 'validation']) {
    for (const relativePath of await sourceFiles(`src/ui/features/prompt-studio/${domain}`)) {
      if (/prompt-studio-drawer/u.test(await read(relativePath))) reversedPromptImports.push(relativePath);
    }
  }
  assert.deepEqual(
    reversedPromptImports,
    [],
    `Prompt Studio subdomains import their composing drawer: ${reversedPromptImports.join(', ')}`
  );

  const workbenchTypes = await read('src/ui/features/workbench/workbench-types.ts');
  assert.doesNotMatch(workbenchTypes, /RoutePreset|RouteModule|PendingRouteImport|PromptPresetContextValue/u);

  const promptRootEntries = await readdir(path.join(root, 'src/ui/features/prompt-studio'), { withFileTypes: true });
  const legacyGenerationFiles = promptRootEntries
    .filter((entry) => entry.isFile() && /^(?:batch-|use-batch-)/u.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(
    legacyGenerationFiles,
    [],
    `Prompt Studio root retains Generation implementation files: ${legacyGenerationFiles.join(', ')}`
  );
});

test('Prompt Studio and Generation composing controllers remain reviewable', async () => {
  const ceilings = new Map([
    ['src/ui/features/prompt-studio/prompt-studio-drawer.tsx', 180],
    ['src/ui/features/generation/use-generation-studio.ts', 220],
    ['src/ui/features/prompt-studio/routes/use-route-studio.ts', 280]
  ]);
  for (const [relativePath, ceiling] of ceilings) {
    const lines = countLines(await read(relativePath));
    assert.ok(lines <= ceiling, `${relativePath} grew to ${lines} lines (ceiling: ${ceiling})`);
  }
});

test('composed entrypoints load every required partition in dependency order', async () => {
  const startApiBatch = await read('engine/scripts/commands/start_api_batch.ps1');
  const layoutIndex = startApiBatch.indexOf("api-batch-dialog-layout.ps1");
  const dialogIndex = startApiBatch.indexOf("api-batch-dialog.ps1");
  assert.ok(layoutIndex >= 0 && layoutIndex < dialogIndex, 'dialog layout must load before dialog events');

  const queueFacade = await read('engine/scripts/lib/api_batch/queue_runtime.py');
  assert.match(queueFacade, /from api_batch\.queue_freshness import/u);
  assert.match(queueFacade, /from api_batch\.queue_validation import/u);

  const pendingFacade = await read('engine/scripts/lib/pending_asset_resolution.py');
  assert.match(pendingFacade, /from pending_asset_contracts import/u);
  assert.match(pendingFacade, /from pending_asset_episode import/u);
  assert.match(pendingFacade, /from pending_asset_identity import/u);

  const workbench = await read('src/ui/features/workbench/workbench-app.tsx');
  assert.match(workbench, /from "@\/features\/workbench\/workbench-shell"/u);
  assert.match(workbench, /from "@\/features\/workbench\/workbench-view-model"/u);

  const workspaceContracts = await read('src/ui/services/project-workspace-contracts.mjs');
  assert.match(workspaceContracts, /from '\.\/project-workspace-contract-primitives\.mjs'/u);
  assert.match(workspaceContracts, /from '\.\/project-workspace-pipeline-contracts\.mjs'/u);
});
