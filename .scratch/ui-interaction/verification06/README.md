# Ticket06 工作台锁定 UI 验证

`serve.mjs` 提供模拟发布 DTO 和确定性失败，使用正式 React 工作台、hook 和 HTTP adapter；不声称生成了真实 Excel 或完成真实事务。服务端发布、证据与批次冻结由实际服务集成补充。

```powershell
node .scratch/ui-interaction/verification06/serve.mjs
node .scratch/ui-interaction/verification06/check.mjs C:/Users/liuzhuonan/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs
```

每次启动 4238 重置夹具。独立 headless Edge，不连接用户浏览器。

已证明的交互：

- 制作说明有未保存输入时，锁定按钮禁用且没有发布请求。
- 保存后的第一次锁定模拟 Excel 写入失败；工作台不关闭、正文保留、项目未刷新。
- 第二次请求服务记录 published 后主动切断响应；工作台不假报成功，也不因 GET 查到 published 就自动退出。
- 第三次点击使用相同 operationId 和原 expectedRevision 确认幂等结果，即使服务 revision 已更新。
- 只有本次 matching operation 的 published + 完整 Excel receipt 才关闭；项目刷新回调一次，焦点返回“出图队列检查编辑”。
- 再次打开旧 published 项目仍可查看，不自动退出，不主动提交另一锁定。
- 1052／600 截图已保存，600 无水平溢出，页面运行错误为零。

`tests/production-workbench-adapter.test.mjs` 额外拒绝未完成、不同操作和缺 Excel 摘要的成功响应；`tests/production-content-ui.test.mjs` 验证 dirty、未完整和 publishing 状态入口。
