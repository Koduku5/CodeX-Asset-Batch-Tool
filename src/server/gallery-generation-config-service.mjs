import { join } from 'node:path';
import { mkdir, readFile } from 'node:fs/promises';
import { canonicalSha256 } from '../../engine/scripts/lib/pipeline_runtime.mjs';
import { writeJsonFileAtomic } from './storage/atomic-json-file.mjs';
import { assertSafeTargetChain } from './software-workspace/path-safety.mjs';
import { normalizeCanvasBaseUrl } from './intinify-canvas-service.mjs';
import { validateGalleryExecutionSnapshot } from '../shared/gallery-execution-contract.mjs';
import { GalleryApiExecutionError } from './gallery-api-client.mjs';
import { withImagegenPoolTransaction } from '../../engine/scripts/lib/imagegen-pool-transaction.mjs';

const fail = (code, message) => { throw new GalleryApiExecutionError(code, message); };
export function createGalleryGenerationConfigService({ resolveProjectRoot, client }) {
  const sessions = new Map();
  const flights = new Map();
  const paths = async (projectId) => {
    const value = await resolveProjectRoot(projectId);
    const root = typeof value === 'string' ? value : value.rootPath ?? value.projectRoot;
    const folder = join(root, '.ka/state/gallery-generation');
    await assertSafeTargetChain(root, folder, '图库 API 配置');
    await mkdir(folder, { recursive: true });
    await assertSafeTargetChain(root, join(folder, 'configuration.json'), '图库 API 配置文件');
    return { root, folder, file: join(folder, 'configuration.json') };
  };
  const read = async (projectId) => {
    const path = await paths(projectId); let value;
    try { value = JSON.parse(await readFile(path.file, 'utf8')); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return { version: 1, backend: 'builtin', current: null, configurations: {} };
    }
    if (value.version !== 1 || !['builtin', 'api'].includes(value.backend) || !value.configurations) fail('API_CONFIGURATION_INVALID', '已保存的图库执行配置无效');
    for (const [id, entry] of Object.entries(value.configurations)) {
      validateGalleryExecutionSnapshot(entry.snapshot);
      if (entry.snapshot.configurationId !== id || typeof entry.username !== 'string') fail('API_CONFIGURATION_INVALID', 'API 配置引用不一致');
    }
    return value;
  };
  const key = (projectId, baseUrl, username) => canonicalSha256([projectId, baseUrl, username]);
  const serial = (projectId, operation) => {
    const result = (flights.get(projectId) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const path = await paths(projectId);
      return withImagegenPoolTransaction({ lockPath: join(path.folder, '.configuration.lock'),
        lock: { kind: 'gallery_api_configuration', key: projectId, leaseMode: 'transient' }, operation });
    });
    flights.set(projectId, result); return result.finally(() => { if (flights.get(projectId) === result) flights.delete(projectId); });
  };
  const get = async ({ projectId }) => {
    const stored = await read(projectId); const entry = stored.configurations[stored.current];
    return { backend: stored.backend, configuration: entry?.snapshot ?? null, username: entry?.username ?? '',
      connected: Boolean(entry && sessions.has(key(projectId, entry.snapshot.baseUrl, entry.username))) };
  };
  const connect = async ({ projectId, baseUrl, username, password }) => {
    await paths(projectId);
    const { catalog, session } = await client.connect({ baseUrl, username, password });
    sessions.set(key(projectId, catalog.baseUrl, session.username), { ...session, catalog });
    return catalog;
  };
  const put = ({ projectId, ...input }) => serial(projectId, async () => {
    if (!['builtin', 'api'].includes(input.backend)) fail('API_CONFIGURATION_INVALID', '请选择监听出图后端');
    const stored = await read(projectId);
    stored.backend = input.backend;
    if (input.backend === 'api' && Object.keys(input).length === 1) stored.current = null;
    else if (input.backend === 'api') {
      const baseUrl = normalizeCanvasBaseUrl(input.baseUrl);
      const username = typeof input.username === 'string' ? input.username.trim() : '';
      const connected = sessions.get(key(projectId, baseUrl, username));
      if (!connected) fail('API_RECONNECT_REQUIRED', '请在监听配置中连接 API 账号');
      if (!connected.catalog.models.some((item) => item.id === input.modelId)
        || !connected.catalog.projects.some((item) => item.id === input.remoteProjectId)) fail('API_MODEL_SELECTION_REQUIRED', '请明确选择当前账号的项目和生图模型');
      const fields = { baseUrl, remoteProjectId: input.remoteProjectId, modelId: input.modelId,
        imageSize: input.imageSize, aspectRatio: input.aspectRatio, maxWorkers: input.maxWorkers };
      const snapshot = validateGalleryExecutionSnapshot({ backend: 'api', configurationId: canonicalSha256([username, fields]), ...fields });
      stored.current = snapshot.configurationId;
      stored.configurations[snapshot.configurationId] = { snapshot, username };
    }
    await writeJsonFileAtomic((await paths(projectId)).file, stored);
    return get({ projectId });
  });
  const freeze = async ({ projectId }) => {
    const state = await get({ projectId });
    if (state.backend === 'builtin') return { backend: 'builtin' };
    if (!state.connected || !state.configuration) fail('API_RECONNECT_REQUIRED', '请在监听配置中连接并明确选择 API 模型后再执行预设');
    return state.configuration;
  };
  const session = async ({ projectId, snapshot }) => {
    validateGalleryExecutionSnapshot(snapshot);
    const stored = await read(projectId); const entry = stored.configurations[snapshot.configurationId];
    if (!entry || canonicalSha256(entry.snapshot) !== canonicalSha256(snapshot)) fail('API_CONFIGURATION_CONFLICT', '任务使用的 API 配置与保存版本不一致');
    const value = sessions.get(key(projectId, snapshot.baseUrl, entry.username));
    if (!value) fail('API_RECONNECT_REQUIRED', '请在监听配置中重连原 API 账号以继续已冻结任务');
    return value;
  };
  return { get, put, connect, freeze, session };
}
