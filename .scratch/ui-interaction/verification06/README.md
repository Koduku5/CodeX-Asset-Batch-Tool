# Ticket06 锁定发布、批次冻结与工作台验证

这里包含模拟 DTO 故障验证，以及正式 HTTP／发布服务／真实 Excel 的隔离浏览器验证；均不操作用户项目。

## 后端与恢复边界

- `production-workbench-publication.test.mjs`：内部与外部人工表实际 XLSX、正式编号与出场事实，保留复用说明，保存草稿不立即发布；渲染失败、跨文件提交回滚、写成但响应失败及同操作恢复；失败前不向其他季暴露空说明新造型。
- `frozen-production-inputs.test.mjs`：真实 Node builder 和 claim 读取同一批次原正文，取消后拒领旧队列，下一批读取新内容；受影响资产改用新版本路径，旧图和收据字节保留。
- `test_api_batch_frozen_inputs.py`：实际 workflow、freshness 和 SubmissionGate 两次派发之间修改正式资料，继续原批次；新启动拒绝旧队列，精确恢复保留原输入；校验 Node 写入的中文／emoji 发布状态。远端执行回调替换为本地记录器。
- `legacy-production-entry-guard.test.mjs`：编辑中、发布失败、已发布三个状态下，旧公开 world／notes／excel／finish 返回明确 409，Agent 调用为零；现代工作台生成与原发布恢复保留。
- 正式资料、世界观投影、XLSX、范围记录及回执共用有恢复能力的跨文件事务；最终提交与原队列准备／Excel 写入共用 pipeline 锁。系列可消费定义推迟到本地交付后，并一次带上最终正文。

定向验证包括：发布＋系列生产 13 项，正式资料／事务／UI 29 项，旧入口及工作台／交付／旧世界观恢复 32 项，Python API 批次全组 21 项通过；这些组有重叠，不累计为独立测试总数。共享修改另通过 typecheck、服务 import 与 renderer build。全轮回归单列记录，不将本票夹具误称为真实模型出图。

## 真实服务与 Excel

```powershell
node .scratch/ui-interaction/verification06/serve-real.mjs
node .scratch/ui-interaction/verification06/check-real.mjs C:/Users/liuzhuonan/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs
```

4239 每次启动创建 normal、retry 两份临时工作区。两份底层 fixture 的 projectId 相同，因此 HTTP alias 显式映射到对应独立 workspace。预先写入人工核对的世界观与说明，发布经过正式路由、operations、seal/formal/Excel 事务。

`real-result.json` 记录已通过：

- 页面锁定实际生成 XLSX；使用 artifact-tool 重新导入文件，角色表的 ID／名称／说明逐行等于正式资产，世界观表保留完整最终文字，文件 SHA 等于回执。
- 成功退出工作台，刷新回调一次，焦点返回入口。重新打开不会自动退出。
- 再次手动修改说明并保存，旧正式资料 SHA 不变；再次锁定后 Excel 才采用新说明，第二次刷新回调发生。
- retry 工作区使用真正的 `after_workbook_rendered` 故障点留下失败事务；整个页面重新加载后，从服务 `retryExpectedRevision` 和 operationId 恢复原请求，经正式路由重试成功、Excel 摘要匹配。
- 失败期间说明只读；没有世界观调用或图片生成调用。浏览器运行错误为零。

实际批次冻结／取消再建和外部表路线由本票后端与 source 专项检查覆盖，此文件不重复声明为浏览器已执行。

## 发布后监听状态

在 `check-real.mjs` 完成后的同一 4239 服务运行：

```powershell
node .scratch/ui-interaction/verification06/check-monitor.mjs C:/Users/liuzhuonan/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs
```

`monitor.html` 使用正式 ScreenplayPipelinePanel／controller／actions、工作台与真实 supervisor.getStatus。已验证：经校验的发布显示“已锁定并导出”，不提示旧人工审核，不允许取消历史调用；监听继续进入现有工作台，不触发旧 `/excel`、`/recover`、`/finish`、`/continue` 或 `/schedule` 写入。再次编辑并锁定后，发布回调显式刷新监听状态。证据为 `monitor-result.json` 与 `real-monitor-published-1052.png`，pageerror 为零。

`tests/production-publication-status.test.mjs` 另证明 status 只读验证 formal／Excel／world／scope 四份实际文件，任一不匹配不报告完成；修改后未重新锁定投影 idle；原 Agent run 记录发布前后保持深比较一致。

## 模拟 DTO 和响应中断

`serve.mjs` 提供模拟发布 DTO 和确定性失败，使用正式 React 工作台、hook 和 HTTP adapter。这一组不声称生成了真实 Excel。

```powershell
node .scratch/ui-interaction/verification06/serve.mjs
node .scratch/ui-interaction/verification06/check.mjs C:/Users/liuzhuonan/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs
```

每次启动 4238 重置夹具。独立 headless Edge，不连接用户浏览器。

已证明的交互：

- 制作说明有未保存输入时，锁定按钮禁用且没有发布请求。
- 保存后的第一次锁定模拟 Excel 写入失败；工作台不关闭、正文保留、项目未刷新。
- 第二次请求服务记录 published 后主动切断响应；工作台不假报成功，也不因 GET 查到 published 就自动退出。
- 首次失败后整个页面重新加载，仍从服务回执恢复原请求；服务当前 revision 改变不会生成新 operationId。
- 第三次点击使用相同 operationId 和原 expectedRevision 确认幂等结果，即使服务 revision 已更新。
- 只有本次 matching operation 的 published + 完整 Excel receipt 才关闭；项目刷新回调一次，焦点返回“出图队列检查编辑”。
- 再次打开旧 published 项目仍可查看，不自动退出，不主动提交另一锁定。
- 1052／600 截图已保存，600 无水平溢出，页面运行错误为零。

`tests/production-workbench-adapter.test.mjs` 额外拒绝未完成、不同操作和缺 Excel 摘要的成功响应；`tests/production-content-ui.test.mjs` 验证 dirty、未完整和 publishing 状态入口。
