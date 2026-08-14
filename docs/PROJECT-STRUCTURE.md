# 项目结构约束

本仓库是一个桌面软件源码项目，不再把另一个“安装包目录”当作执行层。

## 所有权边界

- `engine/`：正式流水线资源。只放 `assets/` 和 `scripts/`；不得放说明文档、项目 Cache、输出、测试副本或桌面构建产物。
- `skills/`：软件级公共 Skills。运行期必须读取的补充协议放在对应 Skill 自己的 `references/`，但不得复制到用户项目。
- `docs/reference/`：只供开发者查阅的数据结构、资产规则、提示词写法和外部 API 说明，不参与运行，也不进入桌面 sidecar。
- `src/ui/`：React 页面。界面组件、主题、交互和布局放在这里；HTTP/native 调用统一经过 `src/ui/services/`。
- `src/server/`：本地 API、项目隔离、任务调度和原生桥服务端。不得依赖任何仓库外固定路径。
- `desktop/`：WPF/WebView2 宿主，只负责窗口、进程、安全令牌、剪贴板和固定系统动作。
- `.local/`：网页开发模式的可写项目数据，以及桌面预设状态和 WebView2 的可再生 profile。桌面源码运行和发行版都在软件根的 `workspace/` 保存正式项目、Cache 与输出；业务状态不得只存在随机端口的 WebView 存储中。
- `packaging/`：维护可重复的发行目录、运行时合同与安装包脚本；生成物统一进入被忽略的 `artifacts/`。发行版必须显式携带 Node、Python、`@oai/artifact-tool` 和锁定的 sidecar 生产依赖，不回退 PATH 或宿主 Codex 缓存。

## 运行时项目存储所有权

- `state/prompt-studio/`：Prompt Studio 的项目级草稿；由后端 Prompt Studio 服务拥有，不参与剧本 Cache 身份判断。
- `state/metrics/`：阶段耗时等观测状态；由后端计时服务拥有，不证明某个剧本已经切分。
- `cache/screenplay/`：layout v2 的项目生产流水线所有者目录，包含剧本派生数据、生产队列与执行期状态。剧本来源身份由其中的 `screenplay-manifest.json` 明确声明，禁止再以“目录非空”代替身份协议。
- `cache/screenplay/角色出场统计来源.json`：身份与视觉形态消解脚本私有的精确事件账本；只用于在人工待确认四分支应用后事务化重建公开角色统计，不属于 Agent、网页或工作簿可编辑输入。
- `cache/图库/`、`cache/内置参考图/`、`cache/图片返修/`：保持各自独立所有权，不进入生产流水线迁移。
- `assets/`：随项目保存的制作输入与可复用资源；`输出/`：面向用户的交付物；两者都不属于可重建的剧本 Cache。

新代码必须通过 `src/server/project-storage/layout.mjs` 取得后端状态所有者路径。旧 layout v1 项目在无锁、无待恢复事务的安全点，通过 journal 和暂存目录迁移到 `cache/screenplay/`；图库、参考图、返修、聊天、旧草稿与旧计时不随之移动。兼容读取不得演变成第二个写入源。

`screenplay-manifest.json` 使用独立的 `protocolVersion`、`layoutVersion` 和固定 owner，保存剧本来源文件的名称、大小与 SHA-256，并与 `阅读进度.json` 在同一个可恢复事务内提交。协议版本控制字段语义，布局版本控制物理目录；两者的来源指纹不一致、manifest 损坏、迁移未完成或未知版本时必须失败关闭。

## 新功能放置规则

- 新页面或布局：`src/ui/features/<feature>/`。
- 可复用 UI 原语：`src/ui/components/ui/`。
- 前端数据适配器：`src/ui/services/`。
- 新本地 API：`src/server/`，并在对应 adapter 与测试中声明固定 DTO。
- 图库界面：`src/ui/features/gallery/`；图库 DTO 与按图加载统一经过 `src/ui/services/gallery-adapter.mjs`。
- 图库索引/回执：`src/server/gallery/`；返修编排与 native 交接分别位于 `gallery-revision-service.mjs` 和 `gallery-revision-handoff*`，HTTP 只负责固定路由与错误映射。
- 图片返修执行：`engine/scripts/lib/image-revision/`；`engine/scripts/pipeline/get_next_image_revision_job.mjs` 与 `update_image_revision_progress.mjs` 保持薄入口。
- 新流水线动作：`engine/scripts/`，由 `src/server/pipeline-task-runner.mjs` 固定注册；禁止接受网页传入任意命令或路径。
- 新提示词资源：`engine/assets/图片生成/prompts/`，继续遵守 Catalog schema、版本、指纹和迁移契约。
- 新的跨崩溃写入：通用单文件 JSON 复用 `src/server/storage/atomic-json-file.mjs`；多文件业务必须在所属领域增加 journal、恢复入口和故障注入测试，不把通用 storage helper 扩成业务层。
- 新的前端异步请求：在对应 feature hook 中绑定项目 ID、请求 generation 和服务端 revision/job ID；可复用的小型状态判定放入 `src/ui/services/`，不得让旧响应覆盖新项目或新编辑。

## 模块化边界

- 可执行入口保持薄层：解析参数、装配依赖、调用领域模块并映射退出码；业务校验不得重新堆回入口。
- `engine/scripts/lib/api_batch/` 分别负责队列契约、远端传输、文件安装安全、单项状态机、批次锁与并发调度。
- API 图片批次入口只装配依赖；`item_transitions.py` 负责单项持久状态迁移，`batch_workflow.py` 负责队列规划、恢复、批次锁和终态收口。视觉规格入口把进度、staging 与旧进度迁移交给 `asset_visual_spec_runtime.py`，正式资产级世界观多通道召回与上下文包构建只由 `asset_world_context.py` 负责。
- `pipeline_protocol.py` 与 `pipeline_runtime.mjs` 是稳定兼容门面；新增实现进入各自领域模块，不扩大门面。
- 剧本导入、项目生命周期、分类回滚、视觉规格 staging、pending decisions 和工作簿 delivery transaction 分别拥有独立恢复模块；恢复规则必须与提交协议位于同一领域。
- Node 服务由 `server.mjs`、`server-services.mjs`、`server-http.mjs` 和 `routes/` 组合；领域服务不得反向依赖 HTTP 路由。
- 图库 supervisor 状态机位于 `gallery/revision-supervisor-state.mjs`，图库纯契约与只读操作分别位于 `gallery/service-contracts.mjs`、`gallery/service-read-operations.mjs`；Agent Chat 的 SDK turn 生命周期位于 `codex-agent-chat/turn-runner.mjs`。
- WPF 使用 partial class 按窗口舞台、桥接脚本、API 批次 RPC 和通用 RPC 契约分离；原生互操作只留在桌面层。
- 桌面在线更新以 `ReleaseUpdater` 为供应商无关门面；配置读取、Gitea API 适配、下载校验与缓存所有权分别放在 `ReleaseUpdater.cs`、`ReleaseUpdater.Gitea.cs`、`ReleaseUpdater.Download.cs` 和 `ReleaseUpdater.Storage.cs`。供应商 URL、令牌或跳转规则不得散落到 UI/协调器。
- React 根入口不保存业务逻辑；工作台副作用进入 hook/controller，视图进入对应 feature，协议校验进入 service adapter。
- 图库资产页、版本页和图片详情状态分别由 `use-gallery-asset-pages.ts`、`use-gallery-version-pages.ts`、`use-gallery-image-details.ts` 管理；adapter 的 DTO 校验集中在 `gallery-adapter-dto.mjs`，不得重新堆回总 hook 或 adapter 门面。

## 图库数据与网页边界

- 每个项目在 `cache/图库/` 保存不可变图片回执、可重建索引和逻辑 current；返修队列与进度位于 `cache/图片返修/`，返修图片位于 `输出/资产图/返修/`。
- `输出/资产图/<类别>/<资产ID>_<名称>.png` 仍是既有 canonical 输出。“设为当前版本”只更新图库指针，不覆盖该文件。
- 图库列表只返回当前项目的资产/版本摘要、Prompt 可用状态和有界预览。完整队列以及整批 Prompt 永远不返回网页。
- 完整 Prompt 仅允许由当前项目作用域内的 `GET /api/projects/<id>/gallery/<imageId>` 返回单张图片详情；服务端必须同时验证项目 ID、固定格式的 `imageId` 和回执归属。图片内容同样只通过按 `imageId` 的受控端点读取，网页不接触磁盘路径。
- 返修交接的绝对项目根、Skill 路径和完整 worker payload 只可进入 native sidecar → WPF 边界；普通 WebView DTO 只携带 `projectId`、`batchId` 和脱敏派发结果。

## 验证门禁

- `npm run check:node-syntax`：自动发现并检查 `src/`、`engine/scripts/`、`tools/` 下全部 Node 模块，新增文件不依赖手写清单。
- `npm run check:engine-python`：递归编译 `engine/scripts/` 下全部 Python 领域模块与薄入口。
- `npm run check:engine-powershell`：使用 PowerShell AST 解析全部命令脚本，防止 dot-source 模块边界破坏语法。
- `npm run check:packaging-powershell`：解析全部发行与安装 PowerShell，并验证运行时合同脚本可加载。
- `npm run check:server`：运行自动 Node 语法发现，并导入服务组合入口验证静态依赖完整性。
- `npm run check:remediation-modules`：兼容入口；复用自动 Node/Python 发现，不再维护易遗漏的文件列表。
- `npm run typecheck` 与 `npm run build`：验证 React/TypeScript 和生产 bundle。
- `npm test`：验证服务、流水线、UI、桌面、安全、打包与性能契约。
- `tests/modular-architecture.test.mjs`：限制源码和公开入口厚度，并阻止领域模块反向依赖兼容门面。
- `npm run check:desktop`：在安装 .NET 10 SDK 的开发机或 CI 中编译 WPF 宿主。

完整完成标准、领域分区和长模块说明见 `docs/MODULARIZATION-AUDIT.md`。

## 禁止事项

- 不从外部安装包目录动态读取执行代码。
- 不把 `node_modules/`、`dist/`、`.local/`、`bin/`、`obj/` 当作源码。
- 不把 `workspace/` 或测试项目打进发行目录与安装包。
- 不让发行版在运行时回退宿主 PATH 或 Codex 缓存；构建输入和安装布局必须通过 `runtime-contract.json` 与发行 smoke 验证。
- 不在 React 组件中直接拼接项目路径或执行命令。
- 不把完整队列、整批 Prompt、剧本、绝对路径或凭据返回网页；仅允许上述项目作用域、按 `imageId` 的单图详情端点返回该图 Prompt。
- 不用复制一整套旧页面的方式开发新功能。
