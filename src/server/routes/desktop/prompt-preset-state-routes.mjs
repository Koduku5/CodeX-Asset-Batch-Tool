import {
  MAX_PROMPT_PRESET_STATE_BYTES
} from '../../prompt-preset-state-store.mjs';

export function createPromptPresetStateRouteHandler({
  HttpError,
  exactRequestKeys,
  readJsonBody,
  requireEmptyBody,
  requireMethod,
  sendJson
}) {
  return async (request, response, pathname, services) => {
    if (pathname !== '/desktop/prompt-preset-state') return false;
    if (!services.promptPresetStateStore) {
      throw new HttpError(503, 'PRESET_STATE_UNAVAILABLE', '桌面预设存储尚未启用');
    }
    if (request.method === 'GET') {
      requireMethod(request, 'GET');
      await requireEmptyBody(request);
      const state = await services.promptPresetStateStore.get();
      sendJson(response, 200, { ok: true, data: { state } });
      return true;
    }
    requireMethod(request, 'PUT');
    const input = exactRequestKeys(
      await readJsonBody(request, MAX_PROMPT_PRESET_STATE_BYTES + 1024),
      ['state'],
      '桌面预设状态'
    );
    const state = await services.promptPresetStateStore.set(input.state);
    sendJson(response, 200, {
      ok: true,
      data: { saved: true, version: state.version, activePresetId: state.activePresetId }
    });
    return true;
  };
}
