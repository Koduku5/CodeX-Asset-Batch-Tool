namespace KA.PromptStudio.Desktop;

internal sealed partial class MainWindow
{
    private const string DesktopBridgeScript = """
        (() => {
          const pending = new Map();
          let sequence = 0;
          // BEGIN GENERATED DESKTOP NOTIFICATION
          const defaultTimeoutMs = 15000;
          const transportErrorCode = "DESKTOP_BRIDGE_ERROR";
          const transportFailureMessage = "桌面操作失败";
          const transportTimeoutMessage = "桌面操作超时";
          const updateProgress = Object.freeze({ method: "updateDownloadProgress", event: "ka-desktop-update-progress" });
          // END GENERATED DESKTOP NOTIFICATION
          window.chrome.webview.addEventListener('message', event => {
            const message = event.data;
            if (!message || message.jsonrpc !== '2.0') return;
            if (message.method === updateProgress.method && message.params) {
              window.dispatchEvent(new CustomEvent(updateProgress.event, { detail: message.params }));
              return;
            }
            if (!pending.has(message.id)) return;
            const waiter = pending.get(message.id);
            pending.delete(message.id);
            clearTimeout(waiter.timer);
            if (message.error) {
              const error = new Error(message.error.message || transportFailureMessage);
              error.code = message.error.code;
              waiter.reject(error);
            } else waiter.resolve(message.result);
          });
          const call = (method, params = {}, timeoutMs = defaultTimeoutMs) => new Promise((resolve, reject) => {
            const id = `desktop-${Date.now()}-${++sequence}`;
            const timer = setTimeout(() => {
              pending.delete(id);
              reject(new Error(transportTimeoutMessage));
            }, timeoutMs);
            pending.set(id, { resolve, reject, timer });
            window.chrome.webview.postMessage({ jsonrpc: '2.0', id, method, params });
          });
          Object.defineProperty(window, 'kaDesktop', {
            value: Object.freeze({ call }), configurable: false, enumerable: false, writable: false
          });
          // BEGIN GENERATED DESKTOP COMMANDS
          const commandPolicy = Object.freeze({
            selectProject: { takesInput: true },
            openProjectDirectory: { takesInput: true },
            openApiBatchSettings: { takesInput: true, fallback: "无限画板 API 配置窗口打开失败" },
            loadApiCatalog: { takesInput: true, timeoutMs: 60000, fallback: "无限画板登录失败" },
            selectApiDirectory: { takesInput: true, timeoutMs: 300000, fallback: "文件夹选择失败" },
            exportGallery: { takesInput: true, timeoutMs: 1800000, fallback: "图库交付导出失败" },
            startApiBatch: { takesInput: true, timeoutMs: 60000, fallback: "无限画板任务启动失败" },
            getApiBatchStatus: { takesInput: true, fallback: "无限画板任务状态读取失败" },
            openCodexLogin: { takesInput: true, fallback: "Codex 登录页面打开失败" },
            openCodexDesktop: { fallback: "Codex Desktop 打开失败" },
            refreshCodexRuntime: { timeoutMs: 70000, fallback: "Codex Desktop 重新检测失败" },
            checkForUpdate: { timeoutMs: 30000, fallback: "检测更新失败" },
            downloadUpdate: { timeoutMs: 7200000, fallback: "下载更新失败" },
            installUpdate: { timeoutMs: 600000, fallback: "无法启动更新安装程序" },
            setStudioDrawerOpen: { takesInput: true, fallback: "桌面窗口调整失败" },
            saveJsonFile: { takesInput: true, timeoutMs: 300000, fallback: "JSON 文件导出失败" }
          });
          // END GENERATED DESKTOP COMMANDS
          const invoke = (method, params, policy) => call(method, params, policy.timeoutMs).then(
            data => ({ ok: true, data }),
            error => ({ ok: false, error: {
              code: transportErrorCode, message: error.message || policy.fallback || transportFailureMessage
            } })
          );
          Object.defineProperty(window, 'kaDesktopBridge', {
            value: Object.freeze(Object.fromEntries(Object.entries(commandPolicy).map(([method, policy]) => [
              method, policy.takesInput
                ? input => invoke(method, input, policy)
                : () => invoke(method, {}, policy)
            ]))),
            configurable: false, enumerable: false, writable: false
          });
        })();
        """;
}
