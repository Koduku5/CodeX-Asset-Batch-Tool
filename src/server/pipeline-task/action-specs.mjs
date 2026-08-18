import { fileURLToPath } from 'node:url';

import { DEFAULT_SOFTWARE_SKILLS_REGISTRY_PATH } from '../software-skill-layout.mjs';

const CODEX_AGENT_WORKER_PATH = fileURLToPath(
  new URL('../codex-agent-worker.mjs', import.meta.url)
);

export { DEFAULT_SOFTWARE_SKILLS_REGISTRY_PATH };

const PIPELINE_STAGE_BY_ACTION = Object.freeze({
  'environment-check': 'split',
  split: 'split',
  'analyze-screenplay': 'analysis',
  'analyze-screenplay-v3': 'analysis',
  'build-world-overview': 'world-overview',
  'complete-asset-visual-specs': 'asset-visual-specs',
  'finalize-after-confirmation': 'asset-visual-specs',
  'validate-and-build-workbook': 'excel',
  'build-builtin-queue': 'excel',
  'classify-prompt-branches': 'excel',
  'run-split-stage': 'split',
  'run-analysis-stage': 'analysis',
  'run-world-overview-stage': 'world-overview',
  'run-asset-visual-specs-stage': 'asset-visual-specs',
  'run-excel-stage': 'excel'
});

const makeCodexAgentCommand = (
  action,
  projectRoot,
  softwareSkillsRegistryPath,
  softwareScriptsRoot,
  runtimeConfig
) => ({
  executable: process.execPath,
  arguments: [
    CODEX_AGENT_WORKER_PATH,
    action,
    projectRoot,
    softwareSkillsRegistryPath,
    softwareScriptsRoot,
    runtimeConfig?.model ?? '',
    runtimeConfig?.reasoningEffort ?? '',
    String(runtimeConfig?.analysisConcurrency ?? 3)
  ],
  cwd: projectRoot
});

const BASE_ACTION_SPECS = Object.freeze({
  'environment-check': Object.freeze({
    requiredFiles: Object.freeze([
      Object.freeze(['scripts', 'commands', 'check_environment.ps1'])
    ]),
    makeCommands(projectRoot, [environmentCheck]) {
      return [{
        executable: 'powershell.exe',
        arguments: [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          environmentCheck,
          '-ProjectRoot',
          projectRoot,
          '-NoInstall'
        ],
        cwd: projectRoot
      }];
    }
  }),
  split: Object.freeze({
    requiredFiles: Object.freeze([
      Object.freeze(['scripts', 'commands', 'python.ps1']),
      Object.freeze(['scripts', 'pipeline', 'extract_screenplay.py'])
    ]),
    makeCommands(projectRoot, [pythonRunner, extractScreenplay]) {
      return [{
        executable: 'powershell.exe',
        arguments: [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          pythonRunner,
          extractScreenplay,
          projectRoot
        ],
        cwd: projectRoot
      }];
    }
  }),
  'validate-and-build-workbook': Object.freeze({
    requiredFiles: Object.freeze([
      Object.freeze(['scripts', 'commands', 'python.ps1']),
      Object.freeze(['scripts', 'pipeline', 'validate_asset_records.py']),
      Object.freeze(['scripts', 'commands', 'node.ps1']),
      Object.freeze(['scripts', 'pipeline', 'build_workbook.mjs'])
    ]),
    makeCommands(projectRoot, [pythonRunner, validateRecords, nodeRunner, buildWorkbook]) {
      return [{
        executable: 'powershell.exe',
        arguments: [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          pythonRunner,
          validateRecords,
          projectRoot
        ],
        cwd: projectRoot
      }, {
        executable: 'powershell.exe',
        arguments: [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          nodeRunner,
          '-ProjectRoot',
          projectRoot,
          buildWorkbook,
          projectRoot
        ],
        cwd: projectRoot
      }];
    }
  }),
  'build-builtin-queue': Object.freeze({
    requiredFiles: Object.freeze([
      Object.freeze(['scripts', 'commands', 'node.ps1']),
      Object.freeze(['scripts', 'pipeline', 'build_image_queue.mjs'])
    ]),
    makeCommands(projectRoot, [nodeRunner, buildImageQueue]) {
      return [{
        executable: 'powershell.exe',
        arguments: [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          nodeRunner,
          '-ProjectRoot',
          projectRoot,
          buildImageQueue,
          projectRoot
        ],
        cwd: projectRoot
      }];
    }
  }),
  'analyze-screenplay': Object.freeze({
    requiresSoftwareSkills: true,
    requiredFiles: Object.freeze([
      Object.freeze(['scripts', 'commands', 'node.ps1']),
      Object.freeze(['scripts', 'commands', 'python.ps1']),
      Object.freeze(['scripts', 'pipeline', 'write_episode_candidates.py']),
      Object.freeze(['scripts', 'pipeline', 'inspect_episode_candidates.py']),
      Object.freeze(['scripts', 'pipeline', 'update_parallel_analysis_progress.py']),
      Object.freeze(['scripts', 'pipeline', 'prepare_semantic_bridge.py']),
      Object.freeze(['scripts', 'pipeline', 'write_semantic_bridge_decision.py']),
      Object.freeze(['scripts', 'pipeline', 'prepare_asset_coreference.py']),
      Object.freeze(['scripts', 'pipeline', 'write_coreference_decision.py']),
      Object.freeze(['scripts', 'pipeline', 'prepare_residual_cases.py']),
      Object.freeze(['scripts', 'pipeline', 'write_residual_coreference_decision.py']),
      Object.freeze(['scripts', 'pipeline', 'finalize_asset_coreference.py']),
      Object.freeze(['assets', '剧本分析', '候选召回规则.json'])
    ]),
    makeCommands(projectRoot, _runtimeFiles, softwareSkillsRegistryPath, taskOptions) {
      return [makeCodexAgentCommand(
        'analyze-screenplay', projectRoot, softwareSkillsRegistryPath,
        taskOptions.softwareScriptsRoot, taskOptions.runtimeConfig
      )];
    }
  }),
  'analyze-screenplay-v3': Object.freeze({
    requiresSoftwareSkills: true,
    requiredFiles: Object.freeze([
      Object.freeze(['scripts', 'commands', 'node.ps1']),
      Object.freeze(['scripts', 'commands', 'python.ps1']),
      Object.freeze(['scripts', 'pipeline', 'asset_v3_shadow.py'])
    ]),
    makeCommands(projectRoot, _runtimeFiles, softwareSkillsRegistryPath, taskOptions) {
      return [makeCodexAgentCommand(
        'analyze-screenplay-v3', projectRoot, softwareSkillsRegistryPath,
        taskOptions.softwareScriptsRoot, taskOptions.runtimeConfig
      )];
    }
  }),
  'build-world-overview': Object.freeze({
    requiresSoftwareSkills: true,
    requiredFiles: Object.freeze([
      Object.freeze(['scripts', 'commands', 'python.ps1']),
      Object.freeze(['scripts', 'pipeline', 'page_world_records.py']),
      Object.freeze(['scripts', 'pipeline', 'finalize_world_overview.py'])
    ]),
    makeCommands(projectRoot, _runtimeFiles, softwareSkillsRegistryPath, taskOptions) {
      return [makeCodexAgentCommand(
        'build-world-overview', projectRoot, softwareSkillsRegistryPath,
        taskOptions.softwareScriptsRoot, taskOptions.runtimeConfig
      )];
    }
  }),
  'complete-asset-visual-specs': Object.freeze({
    requiresSoftwareSkills: true,
    requiredFiles: Object.freeze([
      Object.freeze(['scripts', 'commands', 'python.ps1']),
      Object.freeze(['scripts', 'pipeline', 'asset_visual_specs.py'])
    ]),
    makeCommands(projectRoot, _runtimeFiles, softwareSkillsRegistryPath, taskOptions) {
      return [makeCodexAgentCommand(
        'complete-asset-visual-specs', projectRoot, softwareSkillsRegistryPath,
        taskOptions.softwareScriptsRoot, taskOptions.runtimeConfig
      )];
    }
  }),
  'classify-prompt-branches': Object.freeze({
    requiresSoftwareSkills: true,
    requiredFiles: Object.freeze([
      Object.freeze(['scripts', 'commands', 'node.ps1']),
      Object.freeze(['scripts', 'pipeline', 'build_image_queue.mjs']),
      Object.freeze(['scripts', 'lib', 'prompt_catalog.mjs']),
      Object.freeze(['assets', '图片生成', 'prompts', 'catalog.json']),
      Object.freeze(['assets', '图片生成', 'prompts', 'modifiers', 'condition-modules-v1.json'])
    ]),
    makeCommands(projectRoot, _runtimeFiles, softwareSkillsRegistryPath, taskOptions) {
      return [makeCodexAgentCommand(
        'classify-prompt-branches', projectRoot, softwareSkillsRegistryPath,
        taskOptions.softwareScriptsRoot, taskOptions.runtimeConfig
      )];
    }
  })
});

const PENDING_ASSET_CHECKPOINT_SPEC = Object.freeze({
  pipelineStage: 'asset-visual-specs',
  requiredFiles: Object.freeze([]),
  makeCommands(projectRoot) {
    return [{ checkpoint: 'pending-assets', cwd: projectRoot }];
  }
});

const FULL_PIPELINE_STEPS = Object.freeze([
  'environment-check',
  'split',
  'analyze-screenplay',
  'build-world-overview',
  PENDING_ASSET_CHECKPOINT_SPEC,
  'complete-asset-visual-specs',
  'validate-and-build-workbook'
]);
const FINALIZE_AFTER_CONFIRMATION_STEPS = Object.freeze([
  PENDING_ASSET_CHECKPOINT_SPEC,
  'complete-asset-visual-specs',
  'validate-and-build-workbook'
]);
const ANALYZE_SCREENPLAY_STEPS = Object.freeze(['split', 'analyze-screenplay']);
const SCOPED_WORKBOOK_FINALIZE_SPEC = Object.freeze({
  pipelineStage: 'excel',
  requiredFiles: BASE_ACTION_SPECS['validate-and-build-workbook'].requiredFiles,
  makeCommands(projectRoot, [pythonRunner, validateRecords, nodeRunner, buildWorkbook], _softwareSkillsRegistryPath, taskOptions) {
    return [{
      executable: 'powershell.exe',
      arguments: [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
        pythonRunner, validateRecords, projectRoot
      ],
      cwd: projectRoot
    }, {
      executable: 'powershell.exe',
      arguments: [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
        nodeRunner, '-ProjectRoot', projectRoot, buildWorkbook, projectRoot,
        `--episode-start=${taskOptions.workbookEpisodeStart}`,
        `--episode-end=${taskOptions.workbookEpisodeEnd}`,
        `--asset-types=${taskOptions.workbookAssetTypes.join(',')}`
      ],
      cwd: projectRoot
    }];
  }
});
const SCOPED_WORKBOOK_STEPS = Object.freeze([
  'environment-check', 'split', 'analyze-screenplay', 'build-world-overview',
  PENDING_ASSET_CHECKPOINT_SPEC,
  'complete-asset-visual-specs', SCOPED_WORKBOOK_FINALIZE_SPEC
]);

const resumableSteps = (steps, phase, { resetInterruptedAnalysis = false } = {}) => {
  if (phase === 'split') return steps;
  if (phase === 'analysis') {
    return Object.freeze([
      'environment-check',
      ...(resetInterruptedAnalysis ? ['split'] : []),
      ...steps.slice(2)
    ]);
  }
  if (phase === 'world-overview') {
    // A world-overview failure can be caused by an analysis checkpoint that was
    // accepted by an older contract. Re-run the script-owned analysis preflight
    // before rebuilding the overview: valid episode checkpoints are reused and
    // only invalid episodes are sent back to the Agent for repair.
    return Object.freeze(['environment-check', 'analyze-screenplay', ...steps.slice(3)]);
  }
  if (phase === 'asset-visual-specs') return Object.freeze(['environment-check', ...steps.slice(4)]);
  if (phase === 'excel') return Object.freeze([steps.at(-1)]);
  return null;
};

const makeSequencedActionSpec = (actions) => {
  const steps = Object.freeze(actions.map((action) => Object.freeze({
    id: typeof action === 'string' ? action : null,
    spec: typeof action === 'string' ? BASE_ACTION_SPECS[action] : action
  })));
  return Object.freeze({
    requiresSoftwareSkills: steps.some(({ spec }) => spec.requiresSoftwareSkills),
    requiredFiles: Object.freeze(steps.flatMap(({ spec }) => spec.requiredFiles)),
    makeCommands(projectRoot, runtimeFiles, softwareSkillsRegistryPath, taskOptions) {
      let offset = 0;
      return steps.flatMap(({ id, spec }) => {
        const stepFiles = runtimeFiles.slice(offset, offset + spec.requiredFiles.length);
        offset += spec.requiredFiles.length;
        if (id === 'split' && Number.isInteger(taskOptions?.resumeAnalysisEpisode)) return [];
        const pipelineStage = id === 'environment-check'
          ? null
          : spec.pipelineStage ?? PIPELINE_STAGE_BY_ACTION[id] ?? null;
        return spec.makeCommands(projectRoot, stepFiles, softwareSkillsRegistryPath, taskOptions)
          .map((command) => pipelineStage ? { ...command, pipelineStage } : command);
      });
    }
  });
};

export const ACTION_SPECS = Object.freeze({
  ...BASE_ACTION_SPECS,
  'run-split-stage': BASE_ACTION_SPECS.split,
  'run-analysis-stage': BASE_ACTION_SPECS['analyze-screenplay'],
  'run-world-overview-stage': BASE_ACTION_SPECS['build-world-overview'],
  'run-asset-visual-specs-stage': BASE_ACTION_SPECS['complete-asset-visual-specs'],
  'run-excel-stage': BASE_ACTION_SPECS['validate-and-build-workbook'],
  'analyze-screenplay': makeSequencedActionSpec(ANALYZE_SCREENPLAY_STEPS),
  'build-scoped-workbook': makeSequencedActionSpec(SCOPED_WORKBOOK_STEPS),
  'finalize-after-confirmation': makeSequencedActionSpec(FINALIZE_AFTER_CONFIRMATION_STEPS),
  'run-full-pipeline': makeSequencedActionSpec(FULL_PIPELINE_STEPS)
});

export const resolvePipelineActionSpec = (action, {
  pipelinePhase,
  resetInterruptedAnalysis = false
} = {}) => {
  if (action === 'run-full-pipeline') {
    const steps = resumableSteps(FULL_PIPELINE_STEPS, pipelinePhase, { resetInterruptedAnalysis });
    return steps ? makeSequencedActionSpec(steps) : null;
  }
  if (action === 'build-scoped-workbook') {
    const steps = resumableSteps(SCOPED_WORKBOOK_STEPS, pipelinePhase, { resetInterruptedAnalysis });
    return steps ? makeSequencedActionSpec(steps) : null;
  }
  return ACTION_SPECS[action] ?? null;
};

export const pipelinePhaseForTaskAction = (action) => PIPELINE_STAGE_BY_ACTION[action] ?? null;

export const PIPELINE_TASK_ACTIONS = Object.freeze(Object.keys(ACTION_SPECS));
