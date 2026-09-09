import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import { readProductionWorkbench } from '../../src/server/production-workbench-service.mjs';
import { createProductionWorkbenchOperations } from '../../src/server/production-workbench-operations.mjs';

export async function lockExternalTestProduction(project, workspaceRoot = dirname(project.projectRoot)) {
  const view = await readProductionWorkbench(project, { workspaceRoot });
  const operations = createProductionWorkbenchOperations({
    workspace: { workspaceRoot, getProject: async () => project }, supervisor: {}, delivery: {}
  });
  const locked = await operations.lock({ projectId: project.projectId,
    operationId: `test-external-lock-${view.production.revision}`, expectedRevision: view.production.revision });
  assert.equal(locked.production.lock.state, 'published');
}
