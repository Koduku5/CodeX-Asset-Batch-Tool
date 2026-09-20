// The command transport interface is declared here. Native handlers still own
// semantic parameter validation and their domain-specific result construction.
export const desktopTransport = Object.freeze({
  defaultTimeoutMs: 15000,
  error: { code: 'DESKTOP_BRIDGE_ERROR', fallback: '桌面操作失败', timeout: '桌面操作超时' },
  notification: { method: 'updateDownloadProgress', event: 'ka-desktop-update-progress' },
  commands: [
    { name: 'selectProject', input: '{ projectId: string; expectedRevision: number }', result: 'unknown', nativeAsync: true },
    { name: 'openProjectDirectory', input: '{ projectId: string; kind: "project" | "output" }', result: 'unknown', nativeAsync: true },
    { name: 'openApiBatchSettings', input: `{
      projectId: string
      baseUrl: string
      username: string
      password: string
      maxWorkers: number
      aspectRatio: string
      imageSize: string
    }`, fallback: '无限画板 API 配置窗口打开失败', nativeAsync: true },
    { name: 'loadApiCatalog', input: `{
      projectId: string
      baseUrl: string
      username: string
      password: string
    }`, timeoutMs: 60000, fallback: '无限画板登录失败', nativeAsync: true },
    { name: 'selectApiDirectory', input: '{ purpose: "source" | "output" }', timeoutMs: 300000, fallback: '文件夹选择失败' },
    { name: 'exportGallery', input: '{ projectId: string }', timeoutMs: 1800000, fallback: '图库交付导出失败', nativeAsync: true },
    { name: 'startApiBatch', input: `{
      projectId: string
      baseUrl: string
      username: string
      password: string
      remoteProjectId: string
      modelId: string
      maxWorkers: number
      aspectRatio: string
      imageSize: string
      operation: "generate" | "directory_redraw"
      promptTemplates?: Record<string, string>
      sourceSelectionToken?: string
      outputSelectionToken?: string
      redrawPrompt?: string
    }`, timeoutMs: 60000, fallback: '无限画板任务启动失败', nativeAsync: true, messageSize: 'extended' },
    { name: 'getApiBatchStatus', input: '{ projectId: string }', result: 'any', fallback: '无限画板任务状态读取失败', nativeAsync: true },
    { name: 'openCodexLogin', input: '{ authUrl: string }', fallback: 'Codex 登录页面打开失败' },
    { name: 'openCodexDesktop', fallback: 'Codex Desktop 打开失败' },
    { name: 'refreshCodexRuntime', timeoutMs: 70000, fallback: 'Codex Desktop 重新检测失败', nativeAsync: true },
    { name: 'checkForUpdate', timeoutMs: 30000, fallback: '检测更新失败', nativeAsync: true },
    { name: 'downloadUpdate', timeoutMs: 7200000, fallback: '下载更新失败', nativeAsync: true },
    { name: 'installUpdate', timeoutMs: 600000, fallback: '无法启动更新安装程序', nativeAsync: true },
    { name: 'setStudioDrawerOpen', input: '{ open: boolean; width?: number }', fallback: '桌面窗口调整失败' },
    { name: 'saveJsonFile', input: '{ suggestedName: string; jsonText: string }', timeoutMs: 300000, fallback: 'JSON 文件导出失败', nativeAsync: true, messageSize: 'extended' }
  ]
});
