# Ticket05 UI 合同预览

这里使用正式 React 工作台和已冻结的 HTTP DTO，通过 **模拟服务器状态** 验证 UI 接线。它不调用实际 Agent，不证明正式生产生成、持久化或重试策略已经由后端实现；正式后端的集成验收由根代理追加。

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
