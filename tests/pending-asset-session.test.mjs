import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

// Exercise the component's actual request callbacks/effect cleanup with controlled
// replies. DOM primitives remain React elements; no dialog is opened on a user project.
function hookSession() {
  const slots = [];
  let cursor = 0, dirty = false, component, props, tree;
  const effects = [];
  const changed = (left, right) => !left || left.length !== right.length || right.some((value, i) => !Object.is(value, left[i]));
  const memo = (factory, deps) => {
    const index = cursor++;
    if (!slots[index] || changed(slots[index].deps, deps)) slots[index] = { deps, value: factory() };
    return slots[index].value;
  };
  const effect = (callback, deps) => {
    const index = cursor++;
    if (!slots[index] || changed(slots[index].deps, deps)) {
      const old = slots[index];
      slots[index] = { deps };
      effects.push(() => { old?.cleanup?.(); slots[index].cleanup = callback(); });
    }
  };
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { value: typeof initial === 'function' ? initial() : initial };
      return [slots[index].value, (next) => {
        const value = typeof next === 'function' ? next(slots[index].value) : next;
        if (!Object.is(value, slots[index].value)) { slots[index].value = value; dirty = true; }
      }];
    },
    useRef: (value) => memo(() => ({ current: value }), []),
    useCallback: (callback, deps) => memo(() => callback, deps),
    useEffect: effect, useLayoutEffect: effect,
  };
  const render = (next = props) => {
    props = next;
    let rounds = 0;
    do {
      assert.ok(++rounds < 20, 'component effects must settle');
      dirty = false; cursor = 0; tree = component(props);
      while (effects.length) effects.shift()();
    } while (dirty);
    return tree;
  };
  return { hooks, mount: (value, initial) => { component = value; return render(initial); }, render,
    flush: async () => { await new Promise(setImmediate); return render(); },
    dispose: () => { for (const slot of slots) slot.cleanup?.(); } };
}
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const textOf = (node) => node == null || typeof node === 'boolean' ? '' : Array.isArray(node) ? node.map(textOf).join('') : typeof node === 'object' ? textOf(node.props?.children) : String(node);
const find = (node, predicate) => {
  if (!node || typeof node !== 'object') return null;
  if (predicate(node)) return node;
  for (const child of [node.props?.children ?? node].flat()) {
    if (child === node) continue;
    const result = find(child, predicate);
    if (result) return result;
  }
  return null;
};
const stateFor = (id, status = 'pending') => ({ ready: true, pendingCount: status === 'pending' ? 1 : 0, decidedCount: status === 'resolved' ? 1 : 0,
  items: [{ pendingId: id, candidate: `${id} 项目条目`, proposedCategory: 'characters', status, comparisons: [], conflicts: [] }], targets: [] });

test('pending review ignores late loads, errors and mutation replies after close or project switch', async (t) => {
  const session = hookSession();
  const requests = [], writes = [], notifications = [], closed = [], committed = [];
  globalThis.__pendingSessionTest = { hooks: session.hooks, adapter: {
    getState(input) { const request = { ...input, ...deferred() }; requests.push(request); return request.promise; },
    resolve(input) { const request = { ...input, ...deferred() }; writes.push(request); return request.promise; },
  } };
  const server = await createServer({ configFile: false, appType: 'custom', logLevel: 'silent', root: resolve('.'),
    resolve: { alias: { '@': resolve('src/ui') } }, server: { middlewareMode: true, watch: null }, plugins: [{ name: 'pending-session-ports', enforce: 'pre',
      transform(source, id) {
        if (!id.replaceAll('\\', '/').endsWith('/pending-asset-dialog.tsx')) return;
        return { code: source.replace('from "react"', 'from "virtual:pending-session-hooks"')
          .replace('from "../../services/pending-asset-adapter.mjs"', 'from "virtual:pending-session-adapter"'), map: null };
      },
      resolveId(id) {
        if (id === 'virtual:pending-session-hooks') return '\0pending-session-hooks';
        if (id === 'virtual:pending-session-adapter') return '\0pending-session-adapter';
      },
      load(id) {
        if (id === '\0pending-session-hooks') return 'export const {useState,useRef,useCallback,useEffect,useLayoutEffect} = globalThis.__pendingSessionTest.hooks;';
        if (id === '\0pending-session-adapter') return 'export class PendingAssetAdapter { constructor() { return globalThis.__pendingSessionTest.adapter; } }';
      },
    }, react()] });
  t.after(async () => { session.dispose(); delete globalThis.__pendingSessionTest; await server.close(); });
  const { PendingAssetDialog } = await server.ssrLoadModule('/src/ui/features/pending-assets/pending-asset-dialog.tsx');
  const props = (projectId, open = true) => ({ projectId, open, onOpenChange: (next) => closed.push([projectId, next]),
    onCommitted: () => committed.push(projectId), notify: (message) => notifications.push(message) });
  session.mount(PendingAssetDialog, props('A'));
  session.render(props('A', false));
  session.render(props('B'));
  requests[1].resolve(stateFor('B'));
  assert.match(textOf(await session.flush()), /B 项目条目/);
  requests[0].resolve(stateFor('A'));
  assert.doesNotMatch(textOf(await session.flush()), /A 项目条目/);

  session.render(props('B', false));
  session.render(props('B'));
  const stale = requests.at(-1);
  session.render(props('B', false));
  session.render(props('B'));
  stale.reject(new Error('旧会话失败'));
  const loading = await session.flush();
  assert.doesNotMatch(textOf(loading), /旧会话失败/);
  assert.equal(find(loading, (node) => node.props?.['aria-label'] === '刷新待确认资产').props.disabled, true, 'old finally cannot end the new loading state');
  requests.at(-1).resolve(stateFor('B', 'resolved'));
  const ready = await session.flush();
  const finalize = find(ready, (node) => node.props?.onClick && textOf(node) === '正式应用全部决定');
  assert.ok(finalize);
  finalize.props.onClick();
  assert.equal(writes[0].projectId, 'B');
  session.render(props('C'));
  requests.at(-1).resolve(stateFor('C'));
  await session.flush();
  writes[0].resolve({ appliedCount: 1 });
  const after = await session.flush();
  assert.match(textOf(after), /C 项目条目/);
  assert.deepEqual(notifications, []);
  assert.deepEqual(closed, []);
  assert.deepEqual(committed, []);
});
