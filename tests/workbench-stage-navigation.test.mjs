import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { transformWithOxc } from 'vite';
const dataModule = (source) => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
const path = '../src/ui/features/workbench/use-workbench-stage-card-actions.ts';
const source = await readFile(new URL(path, import.meta.url), 'utf8');
const compiled = (await transformWithOxc(source, path)).code.replace(/^import[\s\S]*?from\s+"([^"]+)"\s*;?/gm, (statement, dependency) => {
  if (dependency === 'react') return 'const React = { useCallback: fn => fn, useRef: current => ({ current }) };';
  if (dependency.endsWith('external-asset-workbook-registration')) return 'const useExternalAssetWorkbookRegistration = args => ({ registerWorkbook: async () => args.onRegistered(), clearValidationErrors() {}, validationErrors: [] });';
  if (dependency.endsWith('upstream-pipeline-gate.mjs') || dependency.endsWith('production-pipeline-presentation.mjs')) {
    return statement.replace(dependency, new URL(`../src/ui/features/workbench/${dependency.split('/').at(-1)}`, import.meta.url).href);
  }
  throw new Error(`Unexpected dependency: ${dependency}`);
});
const { useWorkbenchStageCardActions } = await import(dataModule(compiled));

test('actual stage action hook opens review and configuration without starting tasks, even after completion or while busy', async () => {
  const calls = [];
  const options = { activeProjectId: 'p', externalAssetWorkbookEntryEnabled: true,
    readProjectSelectionIntent: () => 1, notify: () => calls.push('notice'), refreshProject: async () => {},
    setBusyAction() {}, runTask: (action) => calls.push(action),
    openGenerationDock: () => calls.push('configuration'), openProductionWorkbench: () => calls.push('review') };
  for (const projectBusy of [false, true]) {
    const actions = useWorkbenchStageCardActions({ ...options, projectBusy });
    for (const state of ['waiting', 'complete', 'registered']) {
      calls.length = 0; actions.activateStage({ id: 'excel', state, action: 'run-excel-stage' });
      assert.deepEqual(calls, ['review']);
      calls.length = 0; actions.activateStage({ id: 'generation', state, interaction: 'configure-generation' });
      assert.deepEqual(calls, ['configuration']);
    }
    calls.length = 0;
    await actions.onExternalWorkbookInputChange({ currentTarget: { files: [{}], value: 'file' } });
    assert.deepEqual(calls, ['review'], 'registration hands off to review, never direct generation');
  }
  calls.length = 0;
  useWorkbenchStageCardActions({ ...options, activeProjectId: null, projectBusy: false }).activateStage({ id: 'excel' });
  assert.deepEqual(calls, []);
});
