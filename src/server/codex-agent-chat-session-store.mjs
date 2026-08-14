import { lstat, mkdir, readFile, realpath, rm } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import {
  MAX_ACTIVITIES,
  MAX_MESSAGES,
  MAX_MESSAGE_CHARACTERS,
  MAX_REPLY_CHARACTERS
} from './codex-agent-chat/contracts.mjs';
import { writeJsonFileAtomic } from './storage/atomic-json-file.mjs';

export const AGENT_CHAT_SNAPSHOT_VERSION = 1;
export const AGENT_CHAT_SNAPSHOT_FILENAME = 'agent-chat-latest.v1.json';
export const MAX_AGENT_CHAT_SNAPSHOT_BYTES = 768 * 1024;

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const SESSION_ID = /^chat-[a-f0-9-]{36}$/u;
const ITEM_ID = /^(?:message|activity)-[a-f0-9-]{36}$/u;
const STATUSES = new Set(['idle', 'running', 'failed', 'cancelled', 'interrupted']);
const ROLES = new Set(['user', 'assistant']);
const ACTIVITY_KINDS = new Set(['status', 'reasoning', 'plan', 'tool', 'network', 'error']);
const CONFIG_SOURCES = new Set(['local-codex-config', 'software-settings']);
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u;
const REASONING_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh']);
const PROPOSAL_ACTIONS = new Set([
  'run-full-pipeline', 'build-scoped-workbook', 'build-world-overview',
  'validate-and-build-workbook', 'build-builtin-queue', 'classify-prompt-branches',
  'pause-current-task', 'refresh-project'
]);
const WORKBOOK_ASSET_TYPES = new Set(['characters', 'creatures', 'extras', 'scenes', 'props']);
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const INTERRUPTED_MESSAGE = '软件服务重启，本轮 Agent 回复已中断；可继续发送消息恢复历史上下文。';

export class AgentChatSessionStoreError extends Error {
  constructor(code, message, { status = 409, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'AgentChatSessionStoreError';
    this.code = code;
    this.status = status;
  }
}

const fail = (code, message, options) => { throw new AgentChatSessionStoreError(code, message, options); };
const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, keys) => {
  if (!isRecord(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
};
const cleanText = (value, maximum, { empty = false, nullable = false } = {}) => {
  if (nullable && value === null) return null;
  if (typeof value !== 'string' || (!empty && !value.length) || value.length > maximum
    || CONTROL_CHARACTERS.test(value)) fail('INVALID_AGENT_CHAT_SNAPSHOT', 'Agent 对话快照文本无效');
  return value;
};
const validTimestamp = (value) => {
  cleanText(value, 64);
  if (!Number.isFinite(Date.parse(value))) fail('INVALID_AGENT_CHAT_SNAPSHOT', 'Agent 对话快照时间无效');
  return value;
};
const projectIdValue = (value) => {
  if (typeof value !== 'string' || !PROJECT_ID.test(value)) fail('INVALID_PROJECT_ID', '项目编号无效', { status: 400 });
  return value;
};

const validateRuntimeConfig = (value) => {
  const legacy = exactKeys(value, ['model', 'reasoningEffort', 'modelLabel', 'reasoningEffortLabel', 'source']);
  const current = exactKeys(value, [
    'model', 'reasoningEffort', 'analysisConcurrency', 'modelLabel', 'reasoningEffortLabel', 'source'
  ]);
  if ((!legacy && !current)
    || (value.model !== null && (typeof value.model !== 'string' || !MODEL_NAME.test(value.model)))
    || (value.reasoningEffort !== null && !REASONING_EFFORTS.has(value.reasoningEffort))
    || (!legacy && (!Number.isInteger(value.analysisConcurrency)
      || value.analysisConcurrency < 1 || value.analysisConcurrency > 12))
    || !CONFIG_SOURCES.has(value.source)) {
    fail('INVALID_AGENT_CHAT_SNAPSHOT', 'Agent 对话快照模型配置无效');
  }
  return {
    model: value.model,
    reasoningEffort: value.reasoningEffort,
    analysisConcurrency: legacy ? 3 : value.analysisConcurrency,
    modelLabel: cleanText(value.modelLabel, 128),
    reasoningEffortLabel: cleanText(value.reasoningEffortLabel, 32),
    source: value.source
  };
};

const validateProposal = (value) => {
  if (value === null) return null;
  if (!exactKeys(value, [
    'action', 'label', 'reason', 'workbookEpisodeStart', 'workbookEpisodeEnd', 'workbookAssetTypes'
  ]) || !PROPOSAL_ACTIONS.has(value.action)
    || !Array.isArray(value.workbookAssetTypes)
    || value.workbookAssetTypes.some((item) => !WORKBOOK_ASSET_TYPES.has(item))
    || new Set(value.workbookAssetTypes).size !== value.workbookAssetTypes.length) {
    fail('INVALID_AGENT_CHAT_SNAPSHOT', 'Agent 对话快照操作建议无效');
  }
  if (value.action === 'build-scoped-workbook') {
    if (!Number.isInteger(value.workbookEpisodeStart) || !Number.isInteger(value.workbookEpisodeEnd)
      || value.workbookEpisodeStart < 1 || value.workbookEpisodeEnd > 10000
      || value.workbookEpisodeStart > value.workbookEpisodeEnd || !value.workbookAssetTypes.length) {
      fail('INVALID_AGENT_CHAT_SNAPSHOT', 'Agent 对话快照局部表范围无效');
    }
  } else if (value.workbookEpisodeStart !== null || value.workbookEpisodeEnd !== null
    || value.workbookAssetTypes.length) {
    fail('INVALID_AGENT_CHAT_SNAPSHOT', 'Agent 对话快照操作参数无效');
  }
  return {
    action: value.action,
    label: cleanText(value.label, 80),
    reason: cleanText(value.reason, 240),
    workbookEpisodeStart: value.workbookEpisodeStart,
    workbookEpisodeEnd: value.workbookEpisodeEnd,
    workbookAssetTypes: [...value.workbookAssetTypes]
  };
};

const validateMessage = (value) => {
  const legacyKeys = ['messageId', 'role', 'text', 'createdAt', 'proposal'];
  const currentKeys = [...legacyKeys, 'proposalConfirmed'];
  if ((!exactKeys(value, legacyKeys) && !exactKeys(value, currentKeys))
    || typeof value.messageId !== 'string' || !ITEM_ID.test(value.messageId)
    || !ROLES.has(value.role) || (value.role === 'user' && value.proposal !== null)
    || (Object.hasOwn(value, 'proposalConfirmed') && typeof value.proposalConfirmed !== 'boolean')) {
    fail('INVALID_AGENT_CHAT_SNAPSHOT', 'Agent 对话快照消息无效');
  }
  const proposal = validateProposal(value.proposal);
  const proposalConfirmed = value.proposalConfirmed === true;
  if (proposalConfirmed && (value.role !== 'assistant' || proposal === null)) {
    fail('INVALID_AGENT_CHAT_SNAPSHOT', 'Agent 操作建议确认状态无效');
  }
  return {
    messageId: value.messageId,
    role: value.role,
    text: cleanText(value.text, value.role === 'user' ? MAX_MESSAGE_CHARACTERS : MAX_REPLY_CHARACTERS),
    createdAt: validTimestamp(value.createdAt),
    proposal,
    proposalConfirmed
  };
};

const validateActivity = (value) => {
  if (!exactKeys(value, ['activityId', 'kind', 'text', 'createdAt'])
    || typeof value.activityId !== 'string' || !ITEM_ID.test(value.activityId)
    || !ACTIVITY_KINDS.has(value.kind)) {
    fail('INVALID_AGENT_CHAT_SNAPSHOT', 'Agent 对话快照活动无效');
  }
  return {
    activityId: value.activityId,
    kind: value.kind,
    text: cleanText(value.text, 500),
    createdAt: validTimestamp(value.createdAt)
  };
};

export function validatePersistedAgentSession(value, { expectedProjectId = null } = {}) {
  if (!exactKeys(value, [
    'sessionId', 'projectId', 'status', 'createdAt', 'updatedAt', 'runtimeConfig',
    'messages', 'activities', 'error'
  ]) || typeof value.sessionId !== 'string' || !SESSION_ID.test(value.sessionId)
    || !STATUSES.has(value.status) || !Array.isArray(value.messages) || value.messages.length > MAX_MESSAGES
    || !Array.isArray(value.activities) || value.activities.length > MAX_ACTIVITIES) {
    fail('INVALID_AGENT_CHAT_SNAPSHOT', 'Agent 对话快照格式无效');
  }
  const projectId = projectIdValue(value.projectId);
  if (expectedProjectId !== null && projectId !== expectedProjectId) {
    fail('AGENT_CHAT_PROJECT_MISMATCH', 'Agent 对话快照不属于当前项目');
  }
  return {
    sessionId: value.sessionId,
    projectId,
    status: value.status,
    createdAt: validTimestamp(value.createdAt),
    updatedAt: validTimestamp(value.updatedAt),
    runtimeConfig: validateRuntimeConfig(value.runtimeConfig),
    messages: value.messages.map(validateMessage),
    activities: value.activities.map(validateActivity),
    error: cleanText(value.error, 500, { nullable: true })
  };
}

const isInside = (root, target) => {
  const offset = relative(root, target);
  return Boolean(offset) && offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
};
const lstatOrNull = async (target) => lstat(target).catch((error) => {
  if (error?.code === 'ENOENT') return null;
  throw error;
});
export function createAgentChatSessionStore({
  resolveProjectRoot,
  writeJson = writeJsonFileAtomic
} = {}) {
  if (typeof resolveProjectRoot !== 'function' || typeof writeJson !== 'function') {
    throw new TypeError('Agent chat session store dependencies must be functions');
  }
  const writeQueues = new Map();
  const resolveTarget = async (projectId, { createCache = false } = {}) => {
    projectIdValue(projectId);
    const candidate = await resolveProjectRoot(projectId);
    if (typeof candidate !== 'string' || !isAbsolute(candidate)) fail('PROJECT_ROOT_UNAVAILABLE', 'Agent 项目目录不可用', { status: 503 });
    let projectRoot;
    try {
      const info = await lstat(resolve(candidate));
      projectRoot = await realpath(resolve(candidate));
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('unsafe project root');
    } catch (error) {
      if (error instanceof AgentChatSessionStoreError) throw error;
      fail('PROJECT_ROOT_UNAVAILABLE', 'Agent 项目目录不可用', { status: 503, cause: error });
    }
    const cacheRoot = join(projectRoot, 'cache');
    if (!isInside(projectRoot, cacheRoot)) fail('PROJECT_ROOT_UNSAFE', 'Agent 对话缓存路径越界');
    let cacheInfo = await lstatOrNull(cacheRoot);
    if (!cacheInfo && createCache) {
      await mkdir(cacheRoot);
      cacheInfo = await lstatOrNull(cacheRoot);
    }
    if (!cacheInfo) return { target: null };
    if (!cacheInfo.isDirectory() || cacheInfo.isSymbolicLink()
      || !isInside(projectRoot, await realpath(cacheRoot))) {
      fail('PROJECT_ROOT_UNSAFE', 'Agent 对话缓存目录不安全');
    }
    const target = join(cacheRoot, AGENT_CHAT_SNAPSHOT_FILENAME);
    if (!isInside(projectRoot, target)) fail('PROJECT_ROOT_UNSAFE', 'Agent 对话缓存文件越界');
    return { target };
  };
  const enqueue = (projectId, operation) => {
    const prior = writeQueues.get(projectId) ?? Promise.resolve();
    const current = prior.catch(() => {}).then(operation);
    writeQueues.set(projectId, current);
    return current.finally(() => { if (writeQueues.get(projectId) === current) writeQueues.delete(projectId); });
  };

  return Object.freeze({
    async get({ projectId }) {
      const id = projectIdValue(projectId);
      const { target } = await resolveTarget(id);
      if (!target) return null;
      const info = await lstatOrNull(target);
      if (!info) return null;
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_AGENT_CHAT_SNAPSHOT_BYTES) {
        fail('INVALID_AGENT_CHAT_SNAPSHOT', 'Agent 对话快照文件不安全或超出限制');
      }
      let wrapper;
      try {
        const content = await readFile(target, 'utf8');
        if (Buffer.byteLength(content, 'utf8') > MAX_AGENT_CHAT_SNAPSHOT_BYTES) {
          fail('INVALID_AGENT_CHAT_SNAPSHOT', 'Agent 对话快照文件超出限制');
        }
        wrapper = JSON.parse(content);
      } catch (error) {
        fail('INVALID_AGENT_CHAT_SNAPSHOT', 'Agent 对话快照文件无法读取', { cause: error });
      }
      if (!exactKeys(wrapper, ['version', 'session']) || wrapper.version !== AGENT_CHAT_SNAPSHOT_VERSION) {
        fail('INVALID_AGENT_CHAT_SNAPSHOT', 'Agent 对话快照版本无效');
      }
      const session = validatePersistedAgentSession(wrapper.session, { expectedProjectId: id });
      return session.status === 'running'
        ? { ...session, status: 'interrupted', error: INTERRUPTED_MESSAGE }
        : session;
    },

    set({ projectId, session }) {
      const id = projectIdValue(projectId);
      const normalized = validatePersistedAgentSession(session, { expectedProjectId: id });
      const wrapper = { version: AGENT_CHAT_SNAPSHOT_VERSION, session: normalized };
      if (Buffer.byteLength(JSON.stringify(wrapper), 'utf8') > MAX_AGENT_CHAT_SNAPSHOT_BYTES) {
        fail('AGENT_CHAT_SNAPSHOT_TOO_LARGE', 'Agent 对话快照超出持久化限制', { status: 413 });
      }
      return enqueue(id, async () => {
        const { target } = await resolveTarget(id, { createCache: true });
        await writeJson(target, wrapper);
        return normalized;
      });
    },

    forget({ projectId }) {
      const id = projectIdValue(projectId);
      return enqueue(id, async () => {
        const { target } = await resolveTarget(id);
        if (!target) return { projectId: id, forgotten: true };
        const info = await lstatOrNull(target);
        if (info && (!info.isFile() || info.isSymbolicLink())) {
          fail('INVALID_AGENT_CHAT_SNAPSHOT', 'Agent 对话快照文件不安全');
        }
        if (info) await rm(target);
        return { projectId: id, forgotten: true };
      });
    }
  });
}
