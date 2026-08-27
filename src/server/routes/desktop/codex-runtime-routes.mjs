const MAX_CODEX_RUNTIME_REFRESH_BODY_BYTES = 64 * 1024;
const PUBLIC_STATES = new Set([
  'unavailable',
  'starting',
  'login_required',
  'ready',
  'restarting',
  'runtime_switch_pending',
  'blocked'
]);

export function createCodexRuntimeRouteHandler({
  CodexAppServerStatusError,
  HttpError,
  exactRequestKeys,
  readJsonBody,
  requireMethod,
  sendJson
}) {
  return async (request, response, pathname, services, requireNativeDesktopCapability, security) => {
    if (pathname !== '/desktop/codex-agent/runtime-candidates') return false;
    requireMethod(request, 'POST');
    requireNativeDesktopCapability(request, security);
    if (!services.codexAppServerManager
      || typeof services.codexAppServerManager.refreshCandidates !== 'function') {
      throw new HttpError(503, 'CODEX_RUNTIME_REFRESH_UNAVAILABLE', 'Codex 运行时重探尚未启用');
    }
    const input = exactRequestKeys(
      await readJsonBody(request, MAX_CODEX_RUNTIME_REFRESH_BODY_BYTES),
      ['manifestBase64'],
      'Codex 运行时候选重探'
    );
    if (typeof input.manifestBase64 !== 'string' || input.manifestBase64.length === 0) {
      throw new HttpError(400, 'INVALID_CODEX_RUNTIME_MANIFEST', 'Codex 运行时候选清单无效');
    }
    try {
      const status = await services.codexAppServerManager.refreshCandidates(input.manifestBase64);
      const state = PUBLIC_STATES.has(status?.state) ? status.state : 'blocked';
      sendJson(response, 200, { ok: true, data: { refreshed: true, state } });
    } catch (error) {
      if (error instanceof CodexAppServerStatusError) {
        throw new HttpError(error.status, error.code, error.message);
      }
      throw error;
    }
    return true;
  };
}
