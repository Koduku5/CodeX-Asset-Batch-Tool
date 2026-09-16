import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

test('production workbench creates one page-level workspace read session', async () => {
  const [workbench, session] = await Promise.all([
    readFile('src/ui/features/workbench/production-workbench.tsx', 'utf8'),
    readFile('src/ui/features/workbench/use-production-workspace.ts', 'utf8'),
  ]);

  assert.equal((workbench.match(/useProductionWorkspaceSession\(/gu) ?? []).length, 1);
  assert.equal((workbench.match(/workspaceSession\.read\(/gu) ?? []).length, 3);
  assert.match(session, /export function useProductionWorkspaceSession/u);
  assert.match(session, /requestedKeys/u);
});
