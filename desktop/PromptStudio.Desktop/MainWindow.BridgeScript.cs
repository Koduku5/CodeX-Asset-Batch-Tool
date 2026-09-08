namespace KA.PromptStudio.Desktop;

internal sealed partial class MainWindow
{
    private const string DesktopBridgeScript = """
        (() => {
          const pending = new Map();
          let sequence = 0;
          window.chrome.webview.addEventListener('message', event => {
            const message = event.data;
            if (!message || message.jsonrpc !== '2.0') return;
            if (message.method === 'updateDownloadProgress' && message.params) {
              window.dispatchEvent(new CustomEvent('ka-desktop-update-progress', { detail: message.params }));
              return;
            }
            if (!pending.has(message.id)) return;
            const waiter = pending.get(message.id);
            pending.delete(message.id);
            clearTimeout(waiter.timer);
            if (message.error) {
              const error = new Error(message.error.message || '桌面操作失败');
              error.code = message.error.code;
              waiter.reject(error);
            } else waiter.resolve(message.result);
          });
          const call = (method, params = {}, timeoutMs = 15000) => new Promise((resolve, reject) => {
            const id = `desktop-${Date.now()}-${++sequence}`;
            const timer = setTimeout(() => {
              pending.delete(id);
              reject(new Error('桌面操作超时'));
            }, timeoutMs);
            pending.set(id, { resolve, reject, timer });
            window.chrome.webview.postMessage({ jsonrpc: '2.0', id, method, params });
          });
          Object.defineProperty(window, 'kaDesktop', {
            value: Object.freeze({ call }), configurable: false, enumerable: false, writable: false
          });
          Object.defineProperty(window, 'kaDesktopBridge', {
            value: Object.freeze({
              selectProject: input => call('selectProject', input).then(
                data => ({ ok: true, data }),
                error => ({ ok: false, error: { code: 'DESKTOP_BRIDGE_ERROR', message: error.message || '桌面操作失败' } })
              ),
              openProjectDirectory: input => call('openProjectDirectory', input).then(
                data => ({ ok: true, data }),
                error => ({ ok: false, error: { code: 'DESKTOP_BRIDGE_ERROR', message: error.message || '桌面操作失败' } })
              ),
              openApiBatchSettings: input => call('openApiBatchSettings', input).then(
                data => ({ ok: true, data }),
                error => ({ ok: false, error: { code: 'DESKTOP_BRIDGE_ERROR', message: error.message || '无限画板 API 配置窗口打开失败' } })
              ),
              loadApiCatalog: input => call('loadApiCatalog', input, 60000).then(
                data => ({ ok: true, data }),
                error => ({ ok: false, error: { code: 'DESKTOP_BRIDGE_ERROR', message: error.message || '无限画板登录失败' } })
              ),
              selectApiDirectory: input => call('selectApiDirectory', input, 300000).then(
                data => ({ ok: true, data }),
                error => ({ ok: false, error: { code: 'DESKTOP_BRIDGE_ERROR', message: error.message || '文件夹选择失败' } })
              ),
              exportGallery: input => call('exportGallery', input, 1800000).then(
                data => ({ ok: true, data }),
                error => ({ ok: false, error: { code: 'DESKTOP_BRIDGE_ERROR', message: error.message || '图库交付导出失败' } })
              ),
              startApiBatch: input => call('startApiBatch', input, 60000).then(
                data => ({ ok: true, data }),
                error => ({ ok: false, error: { code: 'DESKTOP_BRIDGE_ERROR', message: error.message || '无限画板任务启动失败' } })
              ),
              getApiBatchStatus: input => call('getApiBatchStatus', input).then(
                data => ({ ok: true, data }),
                error => ({ ok: false, error: { code: 'DESKTOP_BRIDGE_ERROR', message: error.message || '无限画板任务状态读取失败' } })
              ),
              prepareGalleryImageRevision: input => call('prepareGalleryImageRevision', input, 30000).then(
                data => ({ ok: true, data }),
                error => ({ ok: false, error: { code: 'DESKTOP_BRIDGE_ERROR', message: error.message || '图库返修交接失败' } })
              ),
              openCodexLogin: input => call('openCodexLogin', input).then(
                data => ({ ok: true, data }),
                error => ({ ok: false, error: { code: 'DESKTOP_BRIDGE_ERROR', message: error.message || 'Codex 登录页面打开失败' } })
              ),
              openCodexDesktop: () => call('openCodexDesktop', {}).then(
                data => ({ ok: true, data }),
                error => ({ ok: false, error: { code: 'DESKTOP_BRIDGE_ERROR', message: error.message || 'Codex Desktop 打开失败' } })
              ),
              refreshCodexRuntime: () => call('refreshCodexRuntime', {}, 70000).then(
                data => ({ ok: true, data }),
                error => ({ ok: false, error: { code: 'DESKTOP_BRIDGE_ERROR', message: error.message || 'Codex Desktop 重新检测失败' } })
              ),
              checkForUpdate: () => call('checkForUpdate', {}, 30000).then(
                data => ({ ok: true, data }),
                error => ({ ok: false, error: { code: 'DESKTOP_BRIDGE_ERROR', message: error.message || '检测更新失败' } })
              ),
              downloadUpdate: () => call('downloadUpdate', {}, 7200000).then(
                data => ({ ok: true, data }),
                error => ({ ok: false, error: { code: 'DESKTOP_BRIDGE_ERROR', message: error.message || '下载更新失败' } })
              ),
              installUpdate: () => call('installUpdate', {}, 600000).then(
                data => ({ ok: true, data }),
                error => ({ ok: false, error: { code: 'DESKTOP_BRIDGE_ERROR', message: error.message || '无法启动更新安装程序' } })
              ),
              setStudioDrawerOpen: input => call('setStudioDrawerOpen', input).then(
                data => ({ ok: true, data }),
                error => ({ ok: false, error: { code: 'DESKTOP_BRIDGE_ERROR', message: error.message || '桌面窗口调整失败' } })
              ),
              saveJsonFile: input => call('saveJsonFile', input, 300000).then(
                data => ({ ok: true, data }),
                error => ({ ok: false, error: { code: 'DESKTOP_BRIDGE_ERROR', message: error.message || 'JSON 文件导出失败' } })
              )
            }),
            configurable: false, enumerable: false, writable: false
          });
        })();
        """;
}
