const buildQueue = Object.freeze({
  requiredFiles: Object.freeze([
    Object.freeze(['scripts', 'commands', 'node.ps1']),
    Object.freeze(['scripts', 'pipeline', 'build_image_queue.mjs'])
  ]),
  makeCommands(projectRoot, [nodeRunner, buildImageQueue]) {
    return [{ executable: 'powershell.exe', cwd: projectRoot,
      arguments: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
        nodeRunner, '-ProjectRoot', projectRoot, buildImageQueue, projectRoot] }];
  }
});
export const ACTION_SPECS = Object.freeze({ 'build-builtin-queue': buildQueue });
export const resolvePipelineActionSpec = action => ACTION_SPECS[action] ?? null;
export const pipelinePhaseForTaskAction = action => action === 'build-builtin-queue' ? 'generation' : null;
export const PIPELINE_TASK_ACTIONS = Object.freeze(Object.keys(ACTION_SPECS));
