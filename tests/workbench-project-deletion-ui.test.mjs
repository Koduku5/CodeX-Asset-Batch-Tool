import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { Children, createElement, isValidElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

test('busy screenplay projects retain access to coordinated deletion', async () => {
  const server = await createServer({
    configFile: false, appType: 'custom', logLevel: 'silent', root: resolve('.'),
    plugins: [react()], resolve: { alias: { '@': resolve('src/ui') } },
    server: { middlewareMode: true, watch: null },
  });
  try {
    const { useMultiSeasonProjects } = await server.ssrLoadModule('/src/ui/features/workbench/use-multi-season-projects.ts');
    let result;
    function Probe() {
      result = useMultiSeasonProjects({
        activeProjectId: 'project-delete', projectBusy: true,
        projects: [{ projectId: 'project-delete', displayName: '运行中的项目', availability: 'available',
          storageMode: 'isolated-project', statusSummary: { state: 'active', phase: 'analysis' } }],
        refreshProjects: async () => {}, selectProject: async () => true,
        openDestination() {}, notify() {},
      });
      return null;
    }
    renderToStaticMarkup(createElement(Probe));
    assert.equal(result.deleteBlocked, false,
      'the sidebar must let the server cancel and quiesce the screenplay instead of requiring it to be idle');
  } finally { await server.close(); }
});

test('deletion confirmation submits busy projects and blocks duplicate or unsupported deletion', async () => {
  const server = await createServer({
    configFile: false, appType: 'custom', logLevel: 'silent', root: resolve('.'),
    plugins: [react()], resolve: { alias: { '@': resolve('src/ui') } },
    server: { middlewareMode: true, watch: null },
  });
  try {
    const { WorkbenchProjectDialogs } = await server.ssrLoadModule('/src/ui/features/workbench/workbench-project-dialogs.tsx');
    const { AlertDialogAction } = await server.ssrLoadModule('/src/ui/components/ui/alert-dialog.tsx');
    const findAction = (tree) => {
      for (const node of Children.toArray(tree)) {
        if (!isValidElement(node)) continue;
        if (node.type === AlertDialogAction) return node;
        const match = findAction(node.props.children);
        if (match) return match;
      }
      return null;
    };
    let submitted = 0;
    const renderAction = (patch = {}) => findAction(WorkbenchProjectDialogs({ studio: {
      busyAction: null,
      create: { open: false, name: '', setOpen() {}, setName() {}, submit() {} },
      rename: { open: false, name: '', setOpen() {}, setName() {}, submit() {} },
      remove: { open: true, projectName: '运行中的项目', projectIsIsolated: true,
        projectHasRunningTask: true, setOpen() {}, submit() { submitted++; }, ...patch.remove },
      ...Object.fromEntries(Object.entries(patch).filter(([key]) => key !== 'remove')),
    } }));
    const action = renderAction();
    assert.ok(action, 'confirmation action is present');
    assert.equal(action.props.disabled, false, 'busy execution is handled by the deletion coordinator');
    let prevented = false;
    action.props.onClick({ preventDefault() { prevented = true; } });
    assert.equal(prevented, true, 'dialog stays open until the server settles');
    assert.equal(submitted, 1);
    assert.equal(renderAction({ busyAction: 'delete-project' }).props.disabled, true);
    assert.equal(renderAction({ remove: { projectIsIsolated: false } }).props.disabled, true);
  } finally { await server.close(); }
});
