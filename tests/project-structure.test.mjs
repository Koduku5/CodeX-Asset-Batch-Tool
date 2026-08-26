import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const read = (relativePath) => readFile(path.join(root, relativePath), 'utf8');

test('the product owns its engine, skills, UI, server and desktop boundaries', async () => {
  for (const relativePath of [
    'engine/assets',
    'engine/scripts',
    'docs/reference',
    'skills/registry.json',
    'skills/.agents/skills/ka-episode-asset-analysis/references',
    'skills/.agents/skills/ka-asset-visual-specs/references',
    'skills/.agents/skills/ka-imagegen-orchestrator/references',
    'skills/.agents/skills/ka-imagegen-orchestrator/scripts',
    'skills/.agents/skills/ka-episode-asset-analysis/SKILL.md',
    'skills/.agents/skills/ka-episode-asset-analysis/agents/openai.yaml',
    'skills/.agents/skills/ka-world-overview-synthesis/SKILL.md',
    'skills/.agents/skills/ka-world-overview-synthesis/agents/openai.yaml',
    'skills/.agents/skills/ka-episode-asset-analysis/references/characters-extras.md',
    'skills/.agents/skills/ka-episode-asset-analysis/references/creatures.md',
    'skills/.agents/skills/ka-episode-asset-analysis/references/scenes.md',
    'skills/.agents/skills/ka-episode-asset-analysis/references/props.md',
    'skills/.agents/skills/ka-episode-asset-analysis/references/compiler-observation-contract.md',
    'skills/.agents/skills/ka-episode-asset-analysis/references/observation-category-ontology.md',
    'skills/.agents/skills/ka-episode-asset-analysis/references/observation-mode.md',
    'skills/.agents/skills/ka-asset-visual-specs/SKILL.md',
    'skills/.agents/skills/ka-asset-visual-specs/agents/openai.yaml',
    'skills/.agents/skills/ka-asset-visual-specs/references/characters.md',
    'skills/.agents/skills/ka-asset-visual-specs/references/creatures.md',
    'skills/.agents/skills/ka-asset-visual-specs/references/extras-npcs.md',
    'skills/.agents/skills/ka-asset-visual-specs/references/scenes.md',
    'skills/.agents/skills/ka-asset-visual-specs/references/props.md',
    'skills/.agents/skills/ka-imagegen-orchestrator/SKILL.md',
    'skills/.agents/skills/ka-imagegen-orchestrator/agents/openai.yaml',
    'skills/.agents/skills/ka-imagegen-orchestrator/references/ticket-contract.md',
    'skills/.agents/skills/ka-imagegen-orchestrator/references/supervisor.md',
    'skills/.agents/skills/ka-imagegen-orchestrator/references/worker.md',
    'skills/.agents/skills/ka-imagegen-orchestrator/references/gallery-worker.md',
    'skills/.agents/skills/ka-imagegen-orchestrator/scripts/invoke-worker.ps1',
    'skills/.agents/skills/ka-imagegen-orchestrator/scripts/ticket-contract.psm1',
    'skills/.agents/skills/ka-imagegen-orchestrator/scripts/validate-ticket.ps1',
    'src/ui/App.tsx',
    'src/ui/features/README.md',
    'src/ui/features/workbench/workbench-app.tsx',
    'src/ui/features/workbench/workbench-project-actions.tsx',
    'src/ui/features/gallery/gallery-dialog.tsx',
    'src/ui/features/gallery/use-gallery-asset-pages.ts',
    'src/ui/features/gallery/use-gallery-image-details.ts',
    'src/ui/features/gallery/use-gallery-revision-batches.ts',
    'src/ui/features/gallery/use-gallery-version-pages.ts',
    'src/ui/services/gallery-adapter-dto.mjs',
    'src/ui/services/gallery-adapter-pages.mjs',
    'src/ui/components/task-progress-card.tsx',
    'src/ui/components/ui/feature-primitives.tsx',
    'src/ui/lib/app-types.ts',
    'src/ui/lib/asset-catalog.ts',
    'src/ui/features/prompt-studio/prompt-studio-drawer.tsx',
    'src/ui/features/prompt-studio/prompt-studio-loader.tsx',
    'src/ui/features/prompt-studio/generation-prompt-source.ts',
    'src/ui/features/prompt-studio/fields/prompt-field-list.tsx',
    'src/ui/features/prompt-studio/templates/template-studio.tsx',
    'src/ui/features/prompt-studio/routes/route-studio.tsx',
    'src/ui/features/prompt-studio/routes/use-route-formal-registry.ts',
    'src/ui/features/prompt-studio/presets/prompt-preset-model.ts',
    'src/ui/features/prompt-studio/presets/prompt-preset-context.tsx',
    'src/ui/features/prompt-studio/validation/validation-studio.tsx',
    'src/ui/features/generation/generation-workspace.tsx',
    'src/ui/features/generation/generation-contracts.ts',
    'src/ui/features/generation/use-generation-studio.ts',
    'src/ui/features/generation/configuration/generation-draft-reducer.mjs',
    'src/ui/features/generation/backends/use-api-batch-status.ts',
    'src/ui/features/generation/progress/use-builtin-generation-run.ts',
    'src/ui/features/generation/controls/generation-command-state.mjs',
    'src/ui/services',
    'src/server/server.mjs',
    'src/server/server-http.mjs',
    'src/server/server-services.mjs',
    'src/server/builtin-generation-supervisor.mjs',
    'src/server/builtin-generation/public-status.mjs',
    'src/server/builtin-generation/supervisor-store.mjs',
    'src/server/builtin-generation/supervisor-state.mjs',
    'src/server/software-skill-layout.mjs',
    'src/server/api-batch-supervisor.mjs',
    'src/server/gallery-service.mjs',
    'src/server/gallery-revision-service.mjs',
    'src/server/gallery-revision-supervisor.mjs',
    'src/server/gallery-revision-handoff.mjs',
    'src/server/gallery/blob-store.mjs',
    'src/server/gallery/gallery-index.mjs',
    'src/server/gallery/index-cache.mjs',
    'src/server/gallery/list-contracts.mjs',
    'src/server/gallery/revision-supervisor-state.mjs',
    'src/server/gallery/service-contracts.mjs',
    'src/server/gallery/service-read-operations.mjs',
    'src/server/gallery/thumbnail-store.mjs',
    'src/server/codex-local-runtime.mjs',
    'src/server/storage/atomic-json-file.mjs',
    'src/server/project-storage/layout.mjs',
    'src/server/project-storage/screenplay-migration.mjs',
    'src/shared/prompt-preset-state-contract.mjs',
    'src/server/software-workspace/config.mjs',
    'src/server/software-workspace/runtime-materialization.mjs',
    'src/server/software-workspace/project-lifecycle-recovery.mjs',
    'src/server/routes/api-routes.mjs',
    'src/server/routes/api/system-api-routes.mjs',
    'src/server/routes/api/project-api-routes.mjs',
    'src/server/routes/api/prompt-api-routes.mjs',
    'src/server/routes/desktop-routes.mjs',
    'src/server/routes/static-route.mjs',
    'src/server/codex-agent/asset-extraction-action.mjs',
    'src/server/codex-agent/world-overview-prompt.mjs',
    'src/server/codex-agent/branch-classification-action.mjs',
    'src/server/codex-agent/thread-runner.mjs',
    'src/server/codex-agent/worker-runtime.mjs',
    'src/server/codex-imagegen-handoff/contracts.mjs',
    'src/server/codex-imagegen-handoff/native-dispatch.mjs',
    'src/server/prompt-branch-classification/contracts.mjs',
    'src/server/prompt-branch-classification/recovery.mjs',
    'src/server/codex-agent/build-world-overview.mjs',
    'src/server/codex-agent/complete-asset-visual-specs.mjs',
    'src/server/codex-agent/contracts.mjs',
    'src/server/pipeline-task/action-specs.mjs',
    'src/server/pipeline-task/contracts.mjs',
    'src/server/pipeline-task/runtime-resolution.mjs',
    'src/server/pipeline-task/process-tree.mjs',
    'engine/scripts/lib/prompt_catalog.mjs',
    'engine/scripts/lib/prompt-catalog/core.mjs',
    'engine/scripts/lib/prompt-catalog/loader.mjs',
    'engine/scripts/lib/prompt-catalog/resolver.mjs',
    'engine/scripts/lib/prompt-catalog/validation.mjs',
    'engine/scripts/lib/prompt-catalog/legacy.mjs',
    'engine/scripts/lib/pipeline_runtime.mjs',
    'engine/scripts/lib/pipeline-runtime/prompt-context.mjs',
    'engine/scripts/lib/pipeline-runtime/agent-placeholders.mjs',
    'engine/scripts/lib/pipeline-runtime/prompt-fields.mjs',
    'engine/scripts/lib/pipeline-runtime/builtin-batch.mjs',
    'engine/scripts/lib/pipeline-runtime/prompt-spec.mjs',
    'engine/scripts/lib/image_queue_item_builder.mjs',
    'engine/scripts/lib/validation_receipt.mjs',
    'engine/scripts/lib/image-job/claim-contracts.mjs',
    'engine/scripts/lib/image-job/queue-context.mjs',
    'engine/scripts/lib/image-job/claim-recovery.mjs',
    'engine/scripts/lib/image-job/job-selection.mjs',
    'engine/scripts/lib/image-job/gallery-receipt.mjs',
    'engine/scripts/lib/image-revision/blob-store.mjs',
    'engine/scripts/lib/image-revision/queue-contracts.mjs',
    'engine/scripts/pipeline/get_next_image_revision_job.mjs',
    'engine/scripts/pipeline/update_image_revision_progress.mjs',
    'engine/scripts/lib/directory-redraw/contracts.mjs',
    'engine/scripts/lib/directory-redraw/image-signatures.mjs',
    'engine/scripts/lib/directory-redraw/queue-state.mjs',
    'engine/scripts/lib/workbook/validation.mjs',
    'engine/scripts/lib/workbook/scope-receipt.mjs',
    'engine/scripts/lib/workbook/delivery-transaction.mjs',
    'engine/scripts/lib/workbook/validation-inputs.mjs',
    'engine/scripts/lib/asset_validation_inputs.json',
    'requirements.txt',
    'global.json',
    'engine/scripts/lib/api_batch/__init__.py',
    'engine/scripts/lib/api_batch/image_validation.py',
    'engine/scripts/lib/api_batch/gallery_receipt.py',
    'engine/scripts/lib/api_batch/progress_store.py',
    'engine/scripts/lib/api_batch/canvas_layout.py',
    'engine/scripts/lib/api_batch/file_runtime.py',
    'engine/scripts/lib/api_batch/queue_validation.py',
    'engine/scripts/lib/api_batch/queue_freshness.py',
    'engine/scripts/lib/api_batch/queue_runtime.py',
    'engine/scripts/lib/api_batch/remote_client.py',
    'engine/scripts/lib/api_batch/item_runner.py',
    'engine/scripts/lib/api_batch/item_state.py',
    'engine/scripts/lib/api_batch/item_transitions.py',
    'engine/scripts/lib/api_batch/batch_workflow.py',
    'engine/scripts/lib/api_batch/batch_lock.py',
    'engine/scripts/lib/api_batch/batch_execution.py',
    'engine/scripts/commands/lib/api-batch-contracts.ps1',
    'engine/scripts/commands/lib/api-batch-state.ps1',
    'engine/scripts/commands/lib/api-batch-headless.ps1',
    'engine/scripts/commands/lib/api-batch-dialog-layout.ps1',
    'engine/scripts/commands/lib/api-batch-dialog.ps1',
    'engine/scripts/commands/lib/api-batch-form.ps1',
    'engine/scripts/commands/lib/api-batch-launch.ps1',
    'engine/scripts/commands/check_powershell_syntax.ps1',
    'desktop/PromptStudio.Desktop/MainWindow.Stage.cs',
    'desktop/PromptStudio.Desktop/MainWindow.BridgeScript.cs',
    'desktop/PromptStudio.Desktop/CodexDesktopTaskDispatcher.cs',
    'desktop/PromptStudio.Desktop/DesktopRpcBridge.ApiBatch.cs',
    'desktop/PromptStudio.Desktop/DesktopRpcBridge.GalleryRevision.cs',
    'desktop/PromptStudio.Desktop/DesktopRpcBridge.Contracts.cs',
    'engine/scripts/lib/asset_record_validation.py',
    'engine/scripts/lib/asset_delivery_analysis.py',
    'engine/scripts/lib/asset_validation_receipt.py',
    'engine/scripts/lib/pending_asset_alias_ledger.py',
    'engine/scripts/lib/pending_asset_contracts.py',
    'engine/scripts/lib/pending_asset_decisions.py',
    'engine/scripts/lib/pending_asset_episode.py',
    'engine/scripts/lib/pending_asset_identity.py',
    'engine/scripts/lib/pending_asset_resolution.py',
    'engine/scripts/lib/asset_visual_spec_staging.py',
    'engine/scripts/lib/asset_visual_spec_runtime.py',
    'engine/scripts/lib/screenplay_sources.py',
    'engine/scripts/lib/screenplay_manifest.py',
    'engine/scripts/lib/screenplay_storage_layout.py',
    'engine/scripts/lib/screenplay-storage-layout.mjs',
    'engine/scripts/lib/screenplay_storage_layout.json',
    'engine/scripts/pipeline/resolve_screenplay_cache.py',
    'engine/scripts/lib/pipeline_lock_protocol.py',
    'engine/scripts/lib/pipeline_transaction_protocol.py',
    'engine/scripts/lib/pipeline_protocol.py',
    'engine/scripts/lib/world_delivery_validation.py',
    'engine/scripts/pipeline/asset_engine.py',
    'engine/asset_evidence_compiler/project_pipeline.py',
    'engine/asset_evidence_compiler/formal_publisher.py',
    'packaging/build-release.ps1',
    'tools/check-codex-runtime.mjs',
    'packaging/installer.iss',
    'desktop/PromptStudio.Desktop/PromptStudio.Desktop.csproj'
  ]) await access(path.join(root, relativePath));

  for (const legacyStandaloneEntry of [
    'engine/scripts/commands/progress_viewer.cmd',
    'engine/scripts/commands/progress_viewer.ps1',
    'engine/scripts/commands/start_pipeline_session.ps1',
    'engine/scripts/commands/configure_builtin_prompts.ps1',
    'engine/scripts/commands/open_prompt_settings.ps1',
    'engine/scripts/commands/reset_cache.ps1',
    'engine/scripts/commands/show_pipeline_progress.mjs',
    'engine/references/builtin-prompt-ui.md',
    'engine/references',
    'docs/legacy/ka-script-asset-batch-skill.md',
    'skills/ka-script-pipeline',
    'skills/ka-episode-asset-analysis',
    'skills/ka-asset-visual-specs',
    'src/server/codex-agent/screenplay-analysis-action.mjs',
    'src/server/codex-agent/screenplay-analysis-v3-action.mjs'
  ]) {
    await assert.rejects(access(path.join(root, legacyStandaloneEntry)), { code: 'ENOENT' });
  }

  const server = await read('src/server/server.mjs');
  assert.match(server, /\.\.\/\.\.\/engine\/scripts\/lib\/prompt_catalog\.mjs/u);
  assert.doesNotMatch(server, /ka-script-asset-batch安装包/u);
  assert.match(server, /builtinGenerationSupervisor\?\.shutdown\(\)/u);

  const workspace = await read('src/server/software-workspace.mjs');
  assert.match(workspace, /\.local/u);
  assert.match(workspace, /engineRoot/u);

  const project = await read('desktop/PromptStudio.Desktop/PromptStudio.Desktop.csproj');
  assert.match(project, /<TargetFramework>net10\.0-windows<\/TargetFramework>/u);
  assert.match(project, /<UseWPF>true<\/UseWPF>/u);
  assert.match(project, /Microsoft\.Web\.WebView2/u);
  assert.match(project, /sidecar\\engine/u);
  assert.match(project, /sidecar\\skills/u);
  assert.match(project, /src\\server\\\*\*\\\*\.mjs/u);
  assert.match(project, /sidecar\\src\\server\\%\(RecursiveDir\)/u);
  assert.match(project, /Exclude="[^"]*__pycache__[^"]*\*\.pyc[^"]*"/u);

  const requirements = await read('requirements.txt');
  assert.match(requirements, /^python-docx==1\.2\.0$/mu);
  assert.match(requirements, /^Pillow==12\.3\.0$/mu);

  const dotnetSdk = JSON.parse(await read('global.json'));
  assert.equal(dotnetSdk.sdk.version, '10.0.302');
  assert.equal(dotnetSdk.sdk.rollForward, 'latestPatch');

  const desktopEntry = await read('src/server/desktop-entry.mjs');
  const apiBatchSupervisor = await read('src/server/api-batch-supervisor.mjs');
  assert.match(desktopEntry, /spawn\('explorer\.exe', \[projectRoot\]/u);
  assert.match(desktopEntry, /apiBatchSupervisor\.start\(\{[\s\S]*?executable: 'powershell\.exe',[\s\S]*?scriptPath/u);
  assert.doesNotMatch(desktopEntry, /spawn\('powershell\.exe'/u);
  assert.match(desktopEntry, /createApiBatchSupervisor\(\)[\s\S]*apiBatchSupervisor\.start/u);
  assert.match(apiBatchSupervisor, /detached: false,[\s\S]*windowsHide: true,[\s\S]*stdio: \['ignore', 'pipe', 'pipe'\]/u);
});

test('software skills only link to files that exist inside this repository', async () => {
  for (const relativeSkill of [
    'skills/.agents/skills/ka-episode-asset-analysis/SKILL.md',
    'skills/.agents/skills/ka-asset-visual-specs/SKILL.md',
    'skills/.agents/skills/ka-imagegen-orchestrator/SKILL.md'
  ]) {
    const skillPath = path.join(root, relativeSkill);
    const skill = await readFile(skillPath, 'utf8');
    const links = [...skill.matchAll(/\]\(([^)#]+)(?:#[^)]+)?\)/gu)]
      .map((match) => match[1])
      .filter((target) => !/^[a-z][a-z0-9+.-]*:/iu.test(target));
    assert.ok(links.length > 0, `${relativeSkill} should declare repository-local references`);
    for (const target of links) {
      const resolved = path.resolve(path.dirname(skillPath), decodeURIComponent(target));
      assert.equal(
        resolved.startsWith(`${root}${path.sep}`),
        true,
        `${relativeSkill} must not link outside the software repository: ${target}`
      );
      await access(resolved);
    }
  }
});

test('desktop bulk workspace stays under the software project root instead of defaulting to C drive', async () => {
  const desktopPaths = await read('desktop/PromptStudio.Desktop/DesktopPaths.cs');
  assert.match(desktopPaths, /FindApplicationRoot\(engineRoot\)/u);
  assert.match(desktopPaths, /AppContext\.BaseDirectory/u);
  assert.match(desktopPaths, /PromptStudio\.Desktop\.csproj/u);
  assert.match(desktopPaths, /Path\.Combine\(softwareRoot, "\.local", "desktop", "WebView2"\)/u);
  assert.doesNotMatch(desktopPaths, /LocalApplicationData|OpenFolderDialog|workspace-root\.txt/u);
});
