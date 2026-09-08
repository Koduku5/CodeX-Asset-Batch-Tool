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


## 前序布局断言专项校准

在合入根提交 `ceac048` 后，只校准 `tests/react-desktop-layout.test.mjs` 与 `tests/workbench-command-center-state.test.mjs` 的过时断言，未修改产品代码。

- 01 / 03：侧栏保留监听、Prompt Studio、回收站；图库和出图队列检查编辑位于监听资产区域。多季父项只展开抽屉，不再打开重复选季页；增加抽屉收起不可聚焦、展开动画、季角标不换行的断言。
- 01 后续用户纠正：保留新建云朵 hover 动效与导入加号，删除操作位于项目管理区，不再要求堆在底部或依赖已移除的 `deleteLabel` 变量。
- 05：首阶段完成、继续和阶段入口均停在工作台，禁止旧自动封存与交付；已提交 Excel 的恢复入口继续保留。
- 09：已保存的衍生预设是第四个按需加载的 authoring 页，更新页面集合，同时保留后台轮询不重绘编辑器的原断言。
- 10：API 使用共享后端配置连接账号目录，要求明确项目和模型选择；不再要求旧 `loadApiCatalog` UI 调用，原 API 批次启动与文件夹重绘断言保留。

运行 `node --test tests/react-desktop-layout.test.mjs tests/workbench-command-center-state.test.mjs`：**36 / 36 通过**。本次确认原报告中的七处失败为过时合同断言，未发现需要通过调整产品实现才能解决的问题；这是两份指定文件的专项检查，不代表 Ticket 15 或全量验收完成。
