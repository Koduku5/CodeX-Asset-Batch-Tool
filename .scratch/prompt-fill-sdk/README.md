# 提示词判断与装填迁移到 TypeScript SDK

当前记录：提示词判断与装填沿用 TypeScript SDK；实际 ImageGen 仍使用既有 App Server 路线。本文只记录 SDK 路径的核验，不授权修改分析阶段或图片生成架构。

Gate：SDK execution boundary。当前 service → SDK runner → Codex.startThread().runStreamed() 是文字判断通道；已有业务 session 独立保存输入快照、逐资产断点和事务。保留候选选择、固定字段 schema、最终提示词脚本编译、分类失败项及队列提交协议。

阶段一提取传输无关 service/input，阶段二接入 SDK 并撤掉仅供分类使用的 RPC/claim 观察器，阶段三验证及清理。此迁移以明确模块边界分段；预计新增/修改实现不超过 1,200 行，验证不超过 900 行。退役协议及其专用测试删除单独审计，不以复制旧实现伪装迁移。禁止改变 ImageGen 执行器、资产提取规则、公开 HTTP 路由、资产数据格式、用户模型配置或依赖版本。

基线：主分支 c8ed07b；service、classification session 和失败队列共 43 项通过（baseline.log）。

接线测试发现同字段相同占位符出现两次时，原脚本先替换第一个，第二次便找不到原来的 occurrence=2。该问题直接影响 SDK 填值落到最终提示词，局部修正为从后往前替换，保持输入输出协议不变；用同字段双槽端到端断言覆盖。

验证门：SDK 固定字段输出、失败/取消不写结果、并发任务在回滚前全部收尾、断点续跑、参考图固定副本、服务确实不调用 App Server、现有队列/监督器回归；实际 SDK 0.153.4 + CLI 0.153.4 配本机固定 Responses 服务进行无真实模型调用验证。若影响业务提交或 ImageGen，停止扩展并修复本次 diff。每阶段可通过提交回退；不重置用户项目数据。

依据：[官方 Codex SDK](https://learn.chatgpt.com/docs/codex-sdk)，以及锁定安装包的 runStreamed、outputSchema、AbortSignal、local_image 和 configOverrides 类型与实现。已有 SDK 会话仍有本地日志，迁移不承诺删除内部日志；不再创建/置顶/改名/归档 App Server 托管分类会话。

## 实现与状态

- 主调用变为 `classification service → SDK runner → Codex.startThread().runStreamed()`；参考图理解也由同一 SDK 执行层完成。固定字段 schema 沿用现有 model-output 合同。
- 模型与推理档位读取软件已有配置。每个已冻结输入只生成分支选择和槽位值；最终提示词由本地脚本组装，ImageGen 执行器仍是 App Server。
- CLI 在临时空目录内执行，禁用 shell、MCP、插件、浏览器、ImageGen 等执行入口。只给参考图任务传入已核对内容的固定副本。实际请求中只剩 CLI 默认的 `request_user_input` 声明（仅 Plan mode 可用）；任务不启用 Plan mode，遇到工具事件拒收并终止该次调用。
- 取消通过 SDK AbortSignal 关闭子进程；必须消费完成事件并等事件流退出才保存结果。存储失败会停止同批并发任务，所有任务收尾后才能回滚。每项允许一次独立重试，持续失败的资产进入现有分类失败记录。
- 逐资产 checkpoint、参考分析缓存和业务事务仍由既有 session 持有。恢复时复用已保存答卷，只重新处理未完成项，不通过 App Server 读取/继续分类会话。
- 删除仅供分类使用的 App Server attempt、runner、claim store、notification policy 和对应 RPC 专用测试；ImageGen 的同类模块不变。服务的注入名称改为 `promptBranchClassificationService`。

## 最终验证

吸收并行 UI 工作后的基线为 main `7904546`，无合并冲突。

- `integration.log`：69 项通过，覆盖 SDK 固定字段、反例输出、取消、并发收尾、参考图片及真实 checkpoint 取消续跑、业务提交和服务装配。
- `queue-final.log`：127 项通过，覆盖分类缓存/范围、建队、分类失败、监督器暂停取消恢复、冻结批次。
- `runtime-report.json`：实际 SDK 0.153.4 + CLI 0.153.4 的三个本机协议用例通过：结构化装填、参考图理解后装填、取消与子进程断连。固定响应服务只监听 127.0.0.1，测试使用独立 CODEX_HOME；没有真实模型调用、用户认证读取或 ImageGen 消费。
- `npm run typecheck`、671 个 Node 模块语法检查、服务入口完整 import、`git diff --check` 均通过。
- 初次批量回归有一个取消恢复用例超时；随后主分支和迁移分支单独复跑均通过，最终 127 项批量回归也全部通过。没有为消除测试结果修改等待时长或队列逻辑。
- `architecture-final.log`：9 项通过、1 项原有失败。`workbench-app.tsx` 为 515 行，超过已有 500 行入口检查线；该文件不在本次 diff，主分支相同检查也失败。没有调整检查上限或借迁移修改该 UI 模块。

核心迁移提交为 `164c830`，实现新增/修改在授权的 1,200 行预算内；协议退役删除单独核对无生产引用，只有分类模块受影响。最终证据及测试提交前完整 scope 检查包含暂存、未暂存及全部未跟踪文件，未出现越界路径或未知二进制改动。

复验：在项目根运行 `node .scratch/prompt-fill-sdk/verify-sdk.mjs .verify/prompt-fill-sdk`。生成的测试运行目录不属于用户项目；按给定目录自行保留或清理。

合并只更新代码。4173 正在运行的旧 Node 服务未重启，下一次启动加载 SDK 接线；4251 的阶段卡片验证页不是提示词装填运行服务。
