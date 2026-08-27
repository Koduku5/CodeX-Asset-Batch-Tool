export class PromptPresetStateAdapterError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PromptPresetStateAdapterError';
    this.code = code;
  }
}

const envelopeData = async (response) => {
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload?.ok !== true || !payload.data || typeof payload.data !== 'object') {
    throw new PromptPresetStateAdapterError(
      payload?.error?.code || 'PRESET_STATE_REQUEST_FAILED',
      payload?.error?.message || '桌面预设状态请求失败'
    );
  }
  return payload.data;
};

export class PromptPresetStateAdapter {
  constructor({
    fetchImpl = globalThis.fetch?.bind(globalThis),
    endpoint = '/desktop/prompt-preset-state',
    desktopBridge = globalThis.window?.kaDesktopBridge
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.endpoint = endpoint;
    this.desktopBridge = desktopBridge;
    this.saveQueue = Promise.resolve();
  }

  isAvailable() {
    return Boolean(this.fetchImpl && this.desktopBridge);
  }

  async load() {
    if (!this.isAvailable()) return null;
    const operation = this.saveQueue.then(async () => {
      const response = await this.fetchImpl(this.endpoint, {
        method: 'GET',
        headers: { accept: 'application/json' }
      });
      const data = await envelopeData(response);
      if (data.state !== null && (!data.state || typeof data.state !== 'object' || Array.isArray(data.state))) {
        throw new PromptPresetStateAdapterError('INVALID_PRESET_STATE_RESPONSE', '桌面预设状态响应无效');
      }
      return data.state;
    });
    this.saveQueue = operation.catch(() => undefined);
    return operation;
  }

  async save(state) {
    if (!this.isAvailable()) return { saved: false };
    const operation = this.saveQueue.then(async () => {
      const response = await this.fetchImpl(this.endpoint, {
        method: 'PUT',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ state })
      });
      const data = await envelopeData(response);
      if (data.saved !== true || data.activePresetId !== state.activePresetId) {
        throw new PromptPresetStateAdapterError('INVALID_PRESET_STATE_RECEIPT', '桌面预设状态保存回执无效');
      }
      return data;
    });
    this.saveQueue = operation.catch(() => undefined);
    return operation;
  }
}

export const promptPresetStateAdapter = new PromptPresetStateAdapter();
