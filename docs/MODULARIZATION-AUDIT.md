# 模块化完成审计

本文件记录“模块化完成”的可验证标准。它不是按文件数量判断完成，而是检查入口厚度、职责边界、依赖方向、测试覆盖和发布验证是否同时成立。

## 完成标准

1. 可执行入口只负责参数、依赖装配、事务编排和退出码，不重新实现领域规则。
2. 稳定兼容门面继续保留原导入路径；实现模块不得反向依赖门面。
3. 单个源码模块不超过 550 行；公开入口使用更严格的逐文件上限。
4. React、Node、Python、PowerShell 与 WPF 的边界均有自动测试或编译门禁。
5. `npm ci`、类型检查、生产构建、Node/Python 全量测试、PowerShell AST 检查全部通过。
6. WPF 必须在装有 .NET 10 SDK 的环境执行 `npm run check:desktop`；本机缺少 SDK 时不得伪报为已编译。

上述 1–4 由 `tests/modular-architecture.test.mjs` 和 `tests/project-structure.test.mjs` 自动执行，后续代码一旦把职责堆回入口会直接使测试失败。

## 当前领域分区

- API 出图：队列校验、队列新鲜度、文件安全、单项恢复状态、远端传输、批次锁、并发调度分别位于 `engine/scripts/lib/api_batch/`。
- 待确认资产：输入/前置条件、可修订草稿、编号沿革、单集回写、最终事务编排分别位于 `pending_asset_contracts.py`、`pending_asset_decisions.py`、`pending_asset_identity.py`、`pending_asset_episode.py`、`pending_asset_resolution.py`。
- 视觉规格：稳定输入快照、正式资产级世界观召回、逐资产 staging、request token、恢复清理和一次最终 consolidation 分别位于 `asset_visual_spec_inputs.py`、`asset_world_context.py`、`asset_visual_spec_staging.py` 与薄编排入口。
- 交付校验：稳定输入快照、validation receipt、队列新鲜度、工作簿 delivery journal 与范围 receipt 分离；工作簿和 receipt 的崩溃恢复位于 `workbook/delivery-transaction.mjs`。
- Node 工作区：配置、路径安全、项目元数据、生命周期恢复、共享资产、剧本导入 journal、运行时物化分别独立；主类只保留生命周期与项目操作。
- Node 持久化：通用原子 JSON 写入位于 `src/server/storage/atomic-json-file.mjs`；领域状态继续由各自 schema、CAS 和恢复协议约束。
- React 工作台：项目、任务、Codex、阶段计时、窗口壳层、流水线视图模型和页面编排分别独立；异步请求代际与项目切换失效由 services 中的窄 helper 统一处理。
- PowerShell API 窗口：契约、状态、无头模式、布局、事件编排、执行窗和进程启动分别独立。
- WPF：窗口舞台、桥接脚本、API 批次 RPC 与通用 RPC 契约通过 partial class 分区。

## 热点模块的拆分余量

2026-08-10 的源码整理不提高 550 行总门禁，而是把接近上限的活跃编排器按职责拆开：

- `asset_visual_specs.py`：550 → 320 行；进度、staging 不变量和旧进度迁移进入 `asset_visual_spec_runtime.py`。
- `batch_generate_images.py`：543 → 307 行；队列规划、恢复执行、画板同步与锁收口进入 `api_batch/batch_workflow.py`。
- `api_batch/item_runner.py`：546 → 444 行；单项持久状态迁移与下载回调进入 `api_batch/item_transitions.py`。
- `gallery-revision-supervisor.mjs`：550 → 263 行；状态契约、汇总和状态机进入 `gallery/revision-supervisor-state.mjs`。
- `gallery-service.mjs`：534 → 343 行；纯契约与只读操作分别进入 `gallery/service-contracts.mjs`、`gallery/service-read-operations.mjs`。
- `codex-agent-chat-service.mjs`：536 → 340 行；SDK 流式 turn、超时、取消和重试进入 `codex-agent-chat/turn-runner.mjs`。
- `use-gallery.ts`：532 → 260 行；资产分页、版本分页和图片详情进入三个独立 hook。
- `gallery-adapter.mjs`：518 → 357 行；DTO 校验进入 `gallery-adapter-dto.mjs`。

上述 8 个活跃主模块另设 480 行余量门禁；若继续增长，必须先扩展相应子域。`build_workbook.mjs` 仍是较长的连续交付编排，但继续受 550 行总门禁约束。公开门面的更严格上限保持不变。

## 本次验收结果（2026-08-10）

- `npm run check` 整体退出码为 0；自动发现并语法检查 182 个 Node 生产模块，服务组合入口导入成功。
- Node 测试共 450 项：448 通过、0 失败、2 项因当前 Windows 环境不允许创建符号链接而跳过。
- Python 测试共 44 项：44 通过、0 失败；`engine/scripts/` 全量递归编译通过。
- React/TypeScript 类型检查、Vite 生产构建、PowerShell 全量 AST 检查全部通过。
- 使用 .NET 10 SDK 编译 `PromptStudio.Desktop.csproj`：0 警告、0 错误。
- 静态扫描 `src/`、`engine/scripts/` 和 `desktop/` 后，没有源码模块超过 550 行；8 个本次拆分的活跃主模块均低于 480 行余量门禁，也没有反向门面依赖或新增依赖环。
- 本次只整理源码边界、检查发现机制与文档，没有重建发行目录或安装包；正式发布前仍须按 README 的发布流程重新构建并验证最终提交对应的 manifest、安装包哈希和安装行为。

## 已发现但不属于模块化的功能缺口

Prompt Studio 的单条条件模块调试仍依赖宿主注入的 `promptStudioClassifierBridge.classifyConditionModule`；项目级批量分类已接入正式 Agent 流程，但单条调试没有服务端回退。后续若要统一体验，建议增加项目绑定的只读分类预览 API，并复用现有分类请求/响应契约，避免另建一套判断逻辑。
