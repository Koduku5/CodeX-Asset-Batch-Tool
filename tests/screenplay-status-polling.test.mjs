import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

// Exercise the controller's real request guard and polling effect together.
const source = await readFile(new URL('../src/ui/features/workbench/use-screenplay-pipeline-controller.ts', import.meta.url), 'utf8');
const refresh = source.slice(source.indexOf('  const refreshStatus ='), source.indexOf('  const loadReview ='));
const pollStart = source.lastIndexOf('  React.useEffect(', source.indexOf('    const serverWorkActive ='));
const pollEnd = source.indexOf('\n\n', source.indexOf('  }, [', pollStart));
const createLoop = new Function('React', 'window', 'controlAdapter', 'setStatus', 'selectedProjectId', `
  const projectId = 'p', screenplayAvailable = true, scheduling = true;
  const status = { schedulerActive: true }, requestRevision = { current: 0 };
  const record = value => value, records = value => value || [];
  const setLoading = () => {}, notify = () => {}, safeMessage = () => '';
  ${refresh}
  ${source.slice(pollStart, pollEnd)}
  return refreshStatus;
`);

function harness() {
  let now = 0, sequence = 0, cleanup;
  const timers = new Map(), pending = [], published = [];
  const selectedProjectId = { current: 'p' };
  const schedule = (fn, delay, repeat) => {
    const id = ++sequence;
    timers.set(id, { fn, at: now + delay, repeat });
    return id;
  };
  createLoop({
    useCallback: fn => fn,
    useEffect: fn => { cleanup = fn(); },
  }, {
    setInterval: (fn, delay) => schedule(fn, delay, delay),
    clearInterval: id => timers.delete(id),
    setTimeout: (fn, delay) => schedule(fn, delay, 0),
    clearTimeout: id => timers.delete(id),
  }, {
    getScreenplayPipelineStatus: () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
  }, value => published.push(value), selectedProjectId);
  return {
    pending, published, selectedProjectId, cleanup: () => cleanup(),
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        const entry = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!entry) break;
        const [id, timer] = entry;
        now = timer.at;
        if (timer.repeat) timer.at += timer.repeat;
        else timers.delete(id);
        timer.fn();
        await Promise.resolve();
        await Promise.resolve();
      }
      now = target;
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

test('responses slower than the polling interval still update visible progress without overlapping requests', async () => {
  const h = harness();
  await h.advance(6500);
  h.pending[0].resolve({ completedEpisodes: 6 });
  await h.advance(0);
  assert.deepEqual(h.published, [{ completedEpisodes: 6 }], 'slow successful progress must not be discarded forever');
  assert.equal(h.pending.length, 1, 'only one background status request may be in flight');
  await h.advance(1500);
  assert.equal(h.pending.length, 2);
  h.pending[1].resolve({ completedEpisodes: 8 });
  await h.advance(0);
  assert.equal(h.published.at(-1).completedEpisodes, 8);
  h.cleanup();
});

test('failed reads remain retryable, and cleanup does not restart polling after an in-flight request', async () => {
  const h = harness();
  await h.advance(1500);
  h.pending[0].reject(new Error('temporary read failure'));
  await h.advance(0);
  await h.advance(1500);
  assert.equal(h.pending.length, 2);
  h.cleanup();
  h.selectedProjectId.current = 'another-project';
  h.pending[1].resolve({ completedEpisodes: 8 });
  await h.advance(10000);
  assert.equal(h.pending.length, 2);
  assert.deepEqual(h.published, [], 'an old project response cannot change the selected project');
});
