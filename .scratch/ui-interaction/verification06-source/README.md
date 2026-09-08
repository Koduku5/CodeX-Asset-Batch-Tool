# Ticket 06：配置入口与正式资料来源子任务

新建队只读取 Current Formal Assets。配置出图不再提供另传 Excel 的按钮，旧 HTTP PUT `/asset-table-queue`、内部旧上传 writer、CLI `--asset-table-source-env` 都明确拒绝，提示从监听页面导入外部资产表或锁定核对后的队列。没有删除已登记资料或历史队列；`assetTableQueueSourceFromQueue` 保留供既有冻结任务读取。

真实 Node 子进程执行建队脚本：放入旧临时表队列及人工核对后的正式资产，再以 API 模式建队，结果只包含新正式资产与新制作说明，来源为 formal 指纹，没有继续继承旧临时表来源。各新准备模式均覆盖；缺少正式资料时不会回落旧队列。

定向验证：

```powershell
node --test tests/asset-table-queue-service.test.mjs tests/asset-table-queue-builder.test.mjs tests/project-control-adapter.test.mjs tests/project-api-screenplay-coordination.test.mjs tests/image-queue-asset-source.test.mjs
npm run typecheck
```

首次 40 项通过；追加各准备模式与缺少正式资料的覆盖后重新运行，结果见下方更新。类型检查通过。

隔离浏览器验收：

```powershell
node .scratch/ui-interaction/verification06-source/serve.mjs
node .scratch/ui-interaction/verification06-source/check.mjs <playwright/index.mjs 绝对路径>
```

挂载正式 GenerationWorkspace、真实 hooks 和控件，使用空项目避免读写用户资料，仅验证配置显示与张数交互；不将这个空项目界面作为新批次执行证明。1052×890、600×890 均无重新上传 XLSX 入口，后端、制作风格、张数和窗口控件保留，可从 5 张选择 10 张，浏览器异常为零。截图 configuration-1052.png 已查看。生成请求/在途冻结由 Ticket 06 的独立执行子任务验证。

补跑现有 `react-desktop-layout.test.mjs` 为 15/21；六项失败仍断言旧侧栏图库、旧流水线动作、旧 API catalog 接口等本轮前序已调整结构。该测试文件只更新本子任务涉及的旧传表入口断言，未扩大修改其它断言；不能将其记为全绿。整票锁定发布、Excel 与冻结批次验收由主任务汇总，本文不标记 Ticket 06 完成。

更新：上述五组加 external-asset-registration-service.test.mjs、external-asset-workbook-registration-operation.test.mjs 共 58 / 58 通过；含旧已完成队列字节不变、外部表注册后仅打开配置一次、项目切换 fencing。

发布互斥补充：外部资产表注册在接收上传前检查 publication guard，提交前在 shared identity-review owner 锁内再次检查并执行正式资料事务。publishing/failed 返回 409；上传解析后才开始发布也不写任何目标；实际事务期间观测到同一 owner 锁，成功或拒绝后均释放。external-asset-registration-service 与 project-api-screenplay-coordination 共 32 / 32 通过。此补充依赖主任务提供的 production-publication-guard.mjs，不包含该共享模块的独立作者提交。
