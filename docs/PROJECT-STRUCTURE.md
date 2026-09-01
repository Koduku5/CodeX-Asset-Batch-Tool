# 项目结构约束

本仓库是一个桌面软件源码项目，不再把另一个“安装包目录”当作执行层。

## 所有权边界

- `engine/`：正式流水线资源。只放 `assets/` 和全软件唯一的 `scripts/`；不得放说明文档、项目 Cache、输出、测试副本或桌面构建产物。所有项目都直接执行这里的脚本，不再各自保存脚本快照。
- `skills/`：软件级公共 Skills 的容器；`registry.json` 留在该根目录，所有 Skill 目录无例外统一放入 `skills/.agents/skills/<skill-id>/`。运行期必须读取的补充协议放在对应 Skill 自己的 `references/`，不得在 `skills/` 根或用户项目中保留第二份 Skill。
- `docs/reference/`：只供开发者查阅的数据结构、资产规则、提示词写法和外部 API 说明，不参与运行，也不进入桌面 sidecar。
- `src/ui/`：React 页面。界面组件、主题、交互和布局放在这里；HTTP/native 调用统一经过 `src/ui/services/`。
- `src/server/`：本地 API、项目隔离、任务调度和原生桥服务端。不得依赖任何仓库外固定路径。
- `desktop/`：WPF/WebView2 宿主，只负责窗口、进程、安全令牌、剪贴板和固定系统动作。
- `.local/`：网页开发模式的可写项目数据，以及桌面预设状态和 WebView2 的可再生 profile。桌面源码运行和发行版都在软件根的 `workspace/` 保存正式项目、Cache 与输出；业务状态不得只存在随机端口的 WebView 存储中。
- `packaging/`：维护可重复的发行目录、运行时合同与安装包脚本；生成物统一进入被忽略的 `artifacts/`。发行版必须显式携带 Node、Python、`@oai/artifact-tool` 和锁定的 sidecar 生产依赖，不回退 PATH 或宿主 Codex 缓存。

## 运行时项目存储所有权

跨项目剧本调度状态属于软件 workspace，而不属于任一项目：

```text
<softwareRoot>/workspace/state/screenplay-scheduler/
├─ agent-slots/slot-01.lock.json ... slot-12.lock.json
├─ capacity-waiters/waiter-<id>.lock.json
├─ scheduler.v1.json
├─ .mutation.lock.json
└─ .owner.lock.json
```

`scheduler.v1.json` 只保存项目 admission/config、公平 grant 游标、当前 merge ready 序号和 operation journal。候选提取、逐块归并、世界观和制作说明共享最多十二个 Agent 会话；`agent-slots/` 与 `capacity-waiters/` 是可在 owner 死亡后恢复的瞬态容量声明，不保存 readiness，也不是第二套业务队列。归并可在候选块就绪后立即竞争同一共享容量，不必等全部候选完成。各阶段 readiness 仍由项目内的持久 journal、固定归并块、attempt、partition chain 和 run fence 重建；不得把全局 scheduler 状态扩展成第二套业务队列。

项目内部信封使用 v1，剧本 Cache 使用 layout v4；组合后的项目目录固定为：

```text
<projectRoot>/
├─ .ka/
│  ├─ layout.json
│  ├─ project.json
│  └─ state/
│     ├─ gallery/
│     ├─ image-revisions/
│     ├─ metrics/阶段用时.json
│     └─ prompt-studio/prompt-studio-batch-drafts.v1.json
├─ 剧本/
├─ cache/
│  ├─ .layout.json
│  ├─ screenplay/
│  │  ├─ 元数据/{screenplay-manifest.json,阅读进度.json}
│  │  ├─ 单集原文/第NNN集.json
│  │  ├─ 单集正式结果/第NNN集.json
│  │  ├─ 身份消解/
│  │  │  ├─ 运行.json
│  │  │  ├─ 候选/
│  │  │  ├─ 召回/{输入,回执,清单.json}
│  │  │  ├─ 案件/{输入,回执,清单.json}
│  │  │  ├─ 残余复查/案件/{输入,回执,清单.json}
│  │  │  ├─ 账本/别名称呼.json
│  │  │  ├─ 归并块/{block-001.json,block-002.json,...,*-attempts.json}
│  │  │  └─ 分区/{CURRENT,revisions/<revisionId>.json}
│  │  ├─ 累计记录/{角色记录.json,生物记录.json,群演记录.json,场景记录.json,道具记录.json,世界观记录.json,资产编号沿革.json}
│  │  ├─ 待确认/记录.json
│  │  ├─ 统计/角色出场.json
│  │  ├─ 世界观/{总览.json,分页进度.json}
│  │  ├─ 视觉规格/回填进度.json
│  │  ├─ 出图/
│  │  │  ├─ 队列.json
│  │  │  ├─ 进度.json
│  │  │  ├─ 配置/{内置提示词预设.json,提示词分支匹配.json}
│  │  │  ├─ 批量重绘/
│  │  │  └─ 内置出图/
│  │  ├─ 交付/{validation-receipt.json,资产表范围.json}
│  │  └─ .runtime/
│  │     ├─ locks/{screenplay-run-control.json,screenplay-run-calls/,merge-block-owner.json,first-merge-partition.json,...}
│  │     ├─ transactions/{first-merge-partition.json,...}
│  │     └─ staging/{first-merge-partition,...}/
│  └─ 内置参考图/
│     ├─ 索引.json
│     └─ <风格>/<资产类别>/<sha256>.png
├─ assets/
└─ 输出/
```

- `正式资产.json` 是 Prompt Studio、建队、图库统计和 Excel 制表读取的当前正式资产唯一来源；未发布到这里的中间结果不能被下游消费。
- `累计记录/` 保存候选、归并、世界观和制作说明形成过程中的可恢复证据，不是第二套当前正式资产账本，也不能直接驱动下游。
- `单集正式结果/` 保存“这一集最终用了哪些资产”的完整投影，方便逐集查看；它不是索引，也不是第二套正式账本，可由正式资产及内部证据重建。
- `单集原文/` 是切分后不可随分析改写的原文快照。场次结构需要时直接由快照计算，不再持久化 `单集结构/`。
- `统计/` 只放可重建的汇总统计；进度分别跟随所属领域放在 `元数据/`、`身份消解/`、`世界观/`、`视觉规格/`、`出图/` 和 `.runtime/`，不再平铺到根目录。
- `身份消解/` 是身份与视觉形态流水线的脚本私有子树。候选、召回、案件、残余复查和证据账本都不能写回 `cache/screenplay/` 根目录。
- `身份消解/运行.json` 是剧本 DAG 的 run lifecycle、当前 execution/fence epoch、活动 admission 与 pause/continue operation ledger 的唯一持久 authority；ledger 保存每个控制 operation 原 revision 的结果快照，重放不读取后续可变态。页面 phase 只能投影它，不能驱动恢复。活动调用 lease 只放在 `.runtime/locks/screenplay-run-calls/`，恢复入口对照 lease 后才退休死进程 owner。
- `.ka/project.json` 保存项目身份；`.ka/state/` 保存不属于剧本生产 Cache 的项目状态。图库账本和返修状态不占用 `cache` 根目录，图库成品仍在 `输出/资产图/`。
- `assets/` 是随项目保存的制作输入与可复用资源；`输出/` 是面向用户的交付物，两者均不是剧本 Cache。
- 项目根禁止出现 `scripts/`。执行代码统一来自软件根 `engine/scripts/`；旧项目中的历史脚本副本只在项目空闲、无待恢复事务且路径安全校验通过后删除，否则延后到下一次安全物化。

新代码必须通过固定布局 helper 取得所有者路径。项目内部信封采用独立的 `.ka/layout.json` 版本，不改写 `cache/.layout.json` 的 screenplay layout v4 语义。旧项目根部的 `project.json` 和 `state/` 通过 journal 与暂存目录原子搬入 `.ka/`；旧 layout v1/v2 的剧本数据则只在无活动锁、无待恢复事务的安全点迁入上述领域目录，图库、返修、计时和 Prompt Studio 草稿最终归入 `.ka/state/`，参考图索引归入 `cache/内置参考图/`。新旧目标同时存在时失败关闭，不猜测覆盖；兼容读取不能演变成第二个写入源。

`元数据/screenplay-manifest.json` 使用独立的 `protocolVersion`、`layoutVersion` 和固定 owner，保存剧本来源文件的名称、大小与 SHA-256，并与 `元数据/阅读进度.json` 在同一个可恢复事务内提交。协议版本控制字段语义，布局版本控制物理目录；两者的来源指纹不一致、manifest 损坏、迁移未完成或未知版本时必须失败关闭。

## 新功能放置规则

- 新页面或布局：`src/ui/features/<feature>/`。
- 可复用 UI 原语：`src/ui/components/ui/`。
- 前端数据适配器：`src/ui/services/`。
- 新本地 API：`src/server/`，并在对应 adapter 与测试中声明固定 DTO。
- 图库界面：`src/ui/features/gallery/`；图库 DTO 与按图加载统一经过 `src/ui/services/gallery-adapter.mjs`。
- 图库索引/回执：`src/server/gallery/`；返修编排与 native 交接分别位于 `gallery-revision-service.mjs` 和 `gallery-revision-handoff*`，HTTP 只负责固定路由与错误映射。
- 图片返修执行：`engine/scripts/lib/image-revision/`；生产领取与结算仅由 App Server 三 lane 全局 scheduler 调用 pooled worker。旧 `get_next_image*_job.mjs` 和 `update_image*_progress.mjs` 仅保留为源码级历史测试夹具，并从桌面 Release 精确排除。
- 新流水线动作：`engine/scripts/`，由 `src/server/pipeline-task-runner.mjs` 固定注册；禁止接受网页传入任意命令或路径。
- 新图片生成提示词资源：`engine/assets/图片生成/prompts/`，继续遵守 Catalog schema、版本、指纹和迁移契约。剧本分析 Agent 的可编辑任务提示词统一归 `engine/assets/剧本资产分析/`，由服务端固定任务映射安全读取；完整剧本、候选或归并输入必须作为独立 task data 传递，不得写入提示词文件。
- 新的跨崩溃写入：通用单文件 JSON 复用 `src/server/storage/atomic-json-file.mjs`；多文件业务必须在所属领域增加 journal、恢复入口和故障注入测试，不把通用 storage helper 扩成业务层。
- 新的前端异步请求：在对应 feature hook 中绑定项目 ID、请求 generation 和服务端 revision/job ID；可复用的小型状态判定放入 `src/ui/services/`，不得让旧响应覆盖新项目或新编辑。

## 模块化边界

- 可执行入口保持薄层：解析参数、装配依赖、调用领域模块并映射退出码；业务校验不得重新堆回入口。
- `engine/scripts/lib/api_batch/` 分别负责队列契约、远端传输、文件安装安全、单项状态机、批次锁与并发调度。
- API 图片批次入口只装配依赖；`item_transitions.py` 负责单项持久状态迁移，`batch_workflow.py` 负责队列规划、恢复、批次锁和终态收口。视觉规格入口把进度、staging 与旧进度迁移交给 `asset_visual_spec_runtime.py`，正式资产级世界观多通道召回与上下文包构建只由 `asset_world_context.py` 负责。
- `pipeline_protocol.py` 与 `pipeline_runtime.mjs` 是稳定兼容门面；新增实现进入各自领域模块，不扩大门面。
- 剧本导入、项目生命周期、分类回滚、视觉规格 staging、pending decisions 和工作簿 delivery transaction 分别拥有独立恢复模块；恢复规则必须与提交协议位于同一领域。
- Node 服务由 `server.mjs`、`server-services.mjs`、`server-http.mjs` 和 `routes/` 组合；领域服务不得反向依赖 HTTP 路由。
- 图库 supervisor 状态机位于 `gallery/revision-supervisor-state.mjs`，图库纯契约与只读操作分别位于 `gallery/service-contracts.mjs`、`gallery/service-read-operations.mjs`。
- WPF 使用 partial class 按窗口舞台、桥接脚本、API 批次 RPC 和通用 RPC 契约分离；原生互操作只留在桌面层。
- 桌面在线更新以 `ReleaseUpdater` 为供应商无关门面；配置读取、Gitea API 适配、下载校验与缓存所有权分别放在 `ReleaseUpdater.cs`、`ReleaseUpdater.Gitea.cs`、`ReleaseUpdater.Download.cs` 和 `ReleaseUpdater.Storage.cs`。供应商 URL、令牌或跳转规则不得散落到 UI/协调器。
- React 根入口不保存业务逻辑；工作台副作用进入 hook/controller，视图进入对应 feature，协议校验进入 service adapter。
- 图库资产页、版本页和图片详情状态分别由 `use-gallery-asset-pages.ts`、`use-gallery-version-pages.ts`、`use-gallery-image-details.ts` 管理；adapter 的 DTO 校验由 `gallery-adapter-dto.mjs` 统一装配，图片组子域校验位于 `gallery-adapter-image-groups.mjs`，不得重新堆回总 hook 或 adapter 门面。

## 图库数据与网页边界

- 每个项目在 `.ka/state/gallery/` 保存不可变图片回执、可重建索引和逻辑 current；返修队列与进度位于 `.ka/state/image-revisions/`，返修图片位于 `输出/资产图/返修/`。
- `输出/资产图/<类别>/<资产ID>_<名称>.png` 是主图组稳定的输出主图路径。“设为当前版本”在同一可恢复 exclusive publication 中切换逻辑 current 并同步这份输出副本；图片版本事实仍只来自不可变 receipt/blob。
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
