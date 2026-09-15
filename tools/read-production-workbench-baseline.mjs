import { readProductionWorkbench } from '../src/server/production-workbench-service.mjs';

const valueAfter = name => process.argv[process.argv.indexOf(name) + 1];
const project = { projectRoot: valueAfter('--project-root'), projectId: valueAfter('--project-id') };
const workspaceRoot = valueAfter('--workspace-root');
const count = Number(valueAfter('--count'));
if (!project.projectRoot || !project.projectId || !workspaceRoot || !Number.isSafeInteger(count) || count < 1) {
  throw new Error('invalid baseline read arguments');
}
for (let index = 0; index < count; index += 1) await readProductionWorkbench(project, { workspaceRoot });
