import { readProductionWorkbenchStatus } from '../src/server/production-workbench-status.mjs';

const valueAfter = name => process.argv[process.argv.indexOf(name) + 1];
const project = { projectRoot: valueAfter('--project-root'), projectId: valueAfter('--project-id') };
const count = Number(valueAfter('--count'));
if (!project.projectRoot || !project.projectId || !Number.isSafeInteger(count) || count < 1) {
  throw new Error('invalid status read arguments');
}
for (let index = 0; index < count; index += 1) {
  const status = await readProductionWorkbenchStatus(project);
  if (!status || status.assetCount !== 477) throw new Error('unexpected lightweight status');
}
