# Ticket05 UI 合同预览

这里包含正式 React 工作台的模拟 DTO 验证，以及真实 HTTP 路由、业务服务、磁盘存储的隔离集成验证。两者均不连接真实模型供应商，也不操作用户项目。

## 真实服务集成

```powershell
node .scratch/ui-interaction/verification05/serve-real.mjs
node .scratch/ui-interaction/verification05/check-real.mjs C:/Users/liuzhuonan/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs
```

独立端口 4237，每次启动创建全新临时项目。生成调用正式 `handleProductionWorkbenchApiRoute`、operations、world/note draft runner 和磁盘 store；仅模型结果为确定性夹具，首轮制作说明 runner 等待 `/fixture/release` 放行，以真实检验关闭／重新打开后仍在生成。

`real-result.json` 和 `real-editing-{1291,1052,600}.png` 证明：打开不生成；显式 POST 返回 202；关闭再打开显示真实进度；世界观和完整说明经 PUT 保存后再次打开保留；复用说明只读；第二阶段实际 merge 命令保留所选人工说明，没有新增模型调用。世界观调用 1 次、说明调用 2 次（复用项 0 次）；磁盘没有 seal 或正式发布。三个宽度无页面或工作台水平溢出，浏览器运行错误为零。

这不证明真实模型生成质量、供应商断线恢复或实际主项目数据。相关服务生命周期边界另由 `tests/production-workbench-editing.test.mjs` 验证。

## 模拟 DTO 集成

```powershell
node .scratch/ui-interaction/verification05/serve.mjs
node .scratch/ui-interaction/verification05/check.mjs C:/Users/liuzhuonan/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs
```

独立端口 4236，每次启动重置模拟数据。`workbench.html` 是剧本入口；`workbench.html?external=1` 是已有外部资产表资料入口。Playwright 使用独立 headless Edge，不连接用户浏览器。

## 已验证的 UI 行为

- 打开无疑点完整队列仍等待显式“生成世界观及制作说明”，不自动调用生成，不出现 06 锁定／导表动作。
- 模拟生成中关闭再打开，读取并显示实际 DTO 阶段；生成中自动轮询。模拟部分失败后显示明确重试入口。
- 世界观和说明完整文本可以编辑、分别保存。世界观手写保存不请求新生成。
- 刷新与切换资产不清除手写输入；关闭含未保存内容时提供继续编辑／明确放弃提示。
- 注入一次 HTTP 409，输入保留，刷新最新版本后可重试；如果服务正文已有变化，组件展示新旧资料并要求核对当前输入。
- 模拟重试不覆盖已经保存的世界观与说明；复用说明没有编辑框。
- 第二阶段关系合并仍可以打开原操作窗口，选择一份现有说明保留，结果继续可编辑。
- 已有外部表说明直接展示可编辑内容，没有强制生成入口，用户明确保存才改动正文。
- 浏览器运行错误为零。截图与 `result.json` 记录模拟阶段的 UI 结果。

自动化单元合同：`tests/production-workbench-adapter.test.mjs` 校验精确请求 method／path／完整正文／expectedRevision；`tests/production-content-ui.test.mjs` 覆盖服务器阶段禁用、来源只读及冲突保留输入。既有 `production-review-ui.test.mjs` 继续验证人工消歧不混入制作资料。
