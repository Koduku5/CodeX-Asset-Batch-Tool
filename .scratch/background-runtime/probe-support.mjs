import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const waitUntil = async (predicate, label, timeout = 20_000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await predicate();
    if (value) return value;
    await new Promise((done) => setTimeout(done, 40));
  }
  throw new Error(`Timeout: ${label}`);
};

export async function localProvider({ onRequest = () => {} } = {}) {
  const requests = [];
  const pending = new Set();
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method !== 'POST' || !req.url.endsWith('/responses')) {
      res.writeHead(404).end('Local probe only supports Responses');
      return;
    }
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    onRequest(input);
    requests.push({ path: req.url, model: input.model, time: Date.now() });
    const hold = JSON.stringify(input.input).includes('HOLD_LOCAL_PROBE');
    if (hold) {
      pending.add(res);
      res.once('close', () => pending.delete(res));
      return;
    }
    const id = `resp_local_${requests.length}`;
    const item = { id: `msg_local_${requests.length}`, type: 'message', role: 'assistant',
      status: 'completed', content: [{ type: 'output_text', text: '{"ok":true}', annotations: [] }] };
    const response = { id, object: 'response', created_at: Math.floor(Date.now() / 1000),
      model: 'local-probe', status: 'completed', output: [item],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    for (const event of [
      { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
      { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: '{"ok":true}' },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response }
    ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
  await new Promise((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
  return { requests, url: `http://127.0.0.1:${server.address().port}/v1`, close: async () => {
    for (const res of pending) res.destroy();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  } };
}

export async function isolatedEnvironment(root, providerUrl) {
  const home = join(root, 'codex-home');
  const cwd = join(root, 'work');
  const temp = join(root, 'tmp');
  await Promise.all([home, cwd, temp].map((path) => mkdir(path, { recursive: true })));
  await writeFile(join(home, 'config.toml'), [
    'model = "local-probe"', 'model_provider = "local_probe"',
    'cli_auth_credentials_store = "file"', 'approval_policy = "never"', 'sandbox_mode = "read-only"',
    '[analytics]', 'enabled = false', '[feedback]', 'enabled = false',
    '[model_providers.local_probe]', 'name = "Isolated local verification stub"',
    `base_url = ${JSON.stringify(providerUrl)}`, 'wire_api = "responses"',
    'requires_openai_auth = false', 'supports_websockets = false',
    'request_max_retries = 0', 'stream_max_retries = 0', 'stream_idle_timeout_ms = 15000', ''
  ].join('\n'));
  const allowed = new Set(['systemroot', 'systemdrive', 'windir', 'comspec', 'path', 'pathext',
    'appdata', 'localappdata', 'userprofile', 'programfiles', 'programfiles(x86)', 'programdata']);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.has(key.toLowerCase())));
  Object.assign(env, { CODEX_HOME: home, TEMP: temp, TMP: temp, NO_PROXY: '127.0.0.1,localhost' });
  return { home, cwd, env };
}

export function spawnAppServer(executable, environment) {
  const child = spawn(executable, ['app-server', '--listen', 'stdio://'], {
    cwd: environment.cwd, env: environment.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
  });
  const inflight = new Map();
  const events = [];
  const diagnostics = [];
  let nextId = 0;
  let exited = false;
  child.stderr.on('data', (chunk) => diagnostics.push(chunk.toString()));
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (Object.hasOwn(message, 'id') && !message.method) {
      const waiter = inflight.get(message.id);
      if (!waiter) return;
      inflight.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.error) waiter.reject(Object.assign(new Error(message.error.message), { rpcError: message.error }));
      else waiter.resolve(message.result);
    } else if (message.method && Object.hasOwn(message, 'id')) {
      child.stdin.write(JSON.stringify({ id: message.id, error: { code: -32601, message: 'No host tools in local probe' } }) + '\n');
    } else events.push(message);
  });
  const closed = new Promise((resolve) => child.once('exit', (code, signal) => {
    exited = true;
    for (const waiter of inflight.values()) { clearTimeout(waiter.timer); waiter.reject(new Error(`App Server exited ${code}/${signal}`)); }
    inflight.clear();
    resolve();
  }));
  child.once('error', (error) => {
    for (const waiter of inflight.values()) { clearTimeout(waiter.timer); waiter.reject(error); }
    inflight.clear();
  });
  return {
    events, diagnostics,
    notify(method, params = {}) {
      child.stdin.write(JSON.stringify({ method, params }) + '\n');
    },
    request(method, params = {}) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { inflight.delete(id); reject(new Error(`RPC timeout: ${method}`)); }, 20_000);
        inflight.set(id, { resolve, reject, timer });
        child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
      });
    },
    async initialize() {
      const result = await this.request('initialize', { clientInfo: { name: 'ka-local-probe', title: 'Local runtime probe', version: '1.0' },
        capabilities: { experimentalApi: true } });
      child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
      return result;
    },
    async stop() {
      if (!exited) child.kill();
      await Promise.race([closed, new Promise((done) => setTimeout(done, 3000))]);
      lines.close();
    }
  };
}
