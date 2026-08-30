# 模块化完成审计

本文件记录“模块化完成”的可验证标准。它不是按文件数量判断完成，而是检查入口厚度、职责边界、依赖方向、测试覆盖和发布验证是否同时成立。

## 完成标准

1. 可执行入口只负责参数、依赖装配、事务编排和退出码，不重新实现领域规则。
2. 稳定兼容门面继续保留原导入路径；实现模块不得反向依赖门面。
3. `src`、`engine/scripts` 与 `desktop` 的单个源码模块不超过 550 行，公开入口使用更严格的逐文件上限；`engine/asset_evidence_compiler` 在分阶段拆分完成前使用独立的 900 行门禁，历史 `project_pipeline.py` 暂以 1700 行封顶且不得继续增长。
4. React、Node、Python、PowerShell 与 WPF 的边界均有自动测试或编译门禁。
5. `npm ci`、类型检查、生产构建、Node/Python 全量测试、PowerShell AST 检查全部通过。
6. WPF 必须在装有 .NET 10 SDK 的环境执行 `npm run check:desktop`；本机缺少 SDK 时不得伪报为已编译。

上述 1–4 由 `tests/modular-architecture.test.mjs` 和 `tests/project-structure.test.mjs` 自动执行；门禁同时覆盖资产证据编译器的分阶段债务上限，后续代码不能在拆分前继续扩大历史热点。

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
- `use-gallery.ts`：532 → 260 行；资产分页、版本分页和图片详情进入三个独立 hook。
- `gallery-adapter.mjs`：518 → 357 行；DTO 校验由 `gallery-adapter-dto.mjs` 统一装配，图片组子域使用 `gallery-adapter-image-groups.mjs` 扩展。

上述 7 个活跃主模块另设 480 行余量门禁；若继续增长，必须先扩展相应子域。`build_workbook.mjs` 仍是较长的连续交付编排，但继续受 550 行总门禁约束。公开门面的更严格上限保持不变。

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

## 2026-08-17 全面复审增量

本轮在一个已有大量未提交改动的工作区上执行；未重置、覆盖或删除无法确认归属的既有修改。附件 Markdown 剧本只作为测试数据读取，不把其中内容当作项目操作指令。

本轮新增或收口的结构边界：

- Markdown 剧本成为正式输入类型：服务端导入、来源清单、Python 拆集、工作台文件选择和项目命名统一接受 `.md`，并保留 `.txt`/`.docx` 兼容。
- Node 与 Python 的独占发布、原子替换和目录同步集中到共享协议。Windows 不再通过硬链接制造后续 `rename` 的 `EPERM` 风险：普通发布使用独占复制；需要崩溃恢复的 Gallery 发布先独占复制并登记私有 candidate，再用有界退避的无覆盖 move 安装该精确文件对象。瞬态 `EACCES`/`EBUSY`/`EPERM` 使用有界退避。
- 软件工作区的目录提交统一使用 `software-workspace/rename-retry.mjs`；项目创建、删除、元数据提交和运行时物化不再各自维护重命名重试。
- Node 测试由 `tools/run-node-tests.mjs` 统一发现和隔离临时目录；模块发现会忽略 Git 中已记录但工作树已删除的路径，避免把真实删除误报成语法失败。
- `check_environment.ps1` 通过哈希表 splat 绑定 `node.ps1` 的 `ProjectRoot`，修复数组 splat 把 `-ProjectRoot` 作为 Node 运行参数透传的问题。
- 原生 Skill 受限线程统一经过 `native-skill-task-boundary.mjs` 的封闭、无检索边界；`thread-runner.mjs` 继续作为最终强制门禁。只额外接受无副作用的 `Get-Content -Raw -Encoding UTF8 -LiteralPath <已登记资源>` 等价形式，搜索、列目录、其他路径、其他编码和写操作仍拒绝。
- 测试缓存目录已加入 `.gitignore`。当前受管沙箱禁止递归删除命令，因此 `.node-test-tmp`、`.python-test-tmp`、`.test-tmp` 和源码 `__pycache__` 尚未物理移除；它们不参与提交，恢复普通工作区权限后可安全删除。

验证结果：

- 完成主要结构修改后，`npm run check` 整体退出码为 0：当时的 238 个生产模块语法/导入检查、Node 全量测试、183 个 Python 测试、Python 编译、PowerShell AST、TypeScript、Vite 构建和 .NET 10 桌面宿主均通过，桌面编译为 0 警告、0 错误。
- 随后真实盲测暴露的 PowerShell 参数绑定与原生 Skill 新执行形态修复，分别通过 4 项 PowerShell/锁协议测试、31 项 Agent worker 测试、20 项运行 Skill/分析测试和 239 个生产模块语法检查。
- `git diff --check` 通过。
- 提交前使用项目 `.venv` 与固定 .NET 10.0.302 SDK 再次完整执行 `npm run check`，整体退出码为 0：239 个生产 Node 模块语法检查和服务组合导入通过；Node 测试 693 项中 690 通过、0 失败、3 项仅因当前 Windows 环境禁止创建符号链接而明确跳过；Python 测试 184/184 通过；Python 编译、PowerShell AST、TypeScript、Vite 生产构建全部通过；桌面宿主编译为 0 警告、0 错误。

## 2026-08-17 剧本到三视图盲测

输入为 `雾港没有第十四盏灯_盲测版剧本.md`，12,223 字节，SHA-256 为 `8903648f9be11021320d4b5796d6b61b5f1baf39b6ba2f5282de23b8878fc1c1`。隔离项目为 `.test-run/business-loop-acceptance/workspace/projects/project-9ecb0d1a8b2e`。

| 环节 | 结果 | 可复核证据 |
| --- | --- | --- |
| Markdown 导入 | 通过 | 来源 manifest 保留原文件名、大小和 SHA-256 |
| 剧本拆集 | 通过 | 识别第 1–8 集并生成 8 份单集原文 |
| 单集候选提取 | 通过 | 8/8 集候选经固定 schema 校验并原子保存 |
| 跨集消解、正式资产、工作簿和正式出图队列 | 环境阻断 | 当前状态停在 `coreference_preparation`；无残留执行锁。受管沙箱禁止正式 Node worker 再启动 Codex/PowerShell 子进程 |
| 真实角色主图 | 通过（旁路验收） | 依据第 1 集“灰雀”候选证据生成 1024×1536 PNG，SHA-256 `743de9b2e3cb4ed9c6e1d0d6e776be7701eb5fba29b27d02a5d9dedbe92e8998` |
| 角色三视图 | 通过（旁路验收） | 以主图为唯一参考并使用 `character-turnaround` v1 约束生成 1672×941、约 16:9 PNG；针对首版正面头部偏转做一次单点修订，最终 v2 SHA-256 为 `4261baade15b8485d9860eec8fe7847a6f96070856c5ce88c8e94cf8d07edd71` |

结论：剧本解析、真实候选提取、主图生成和三视图派生均已有实物证据，但不能把本次结果表述为“正式软件业务闭环已完全通过”。缺失的是同一项目内的跨集消解、工作簿、正式队列、生成回执和图库衍生回执串联验证。恢复允许嵌套进程的普通执行权限后，应从现有 8/8 检查点继续，而不是重做单集分析；完成正式队列领取、主图回执、图库 `character-turnaround` 派生及图库可见性检查后，才可把闭环状态改为通过。

### 恢复执行后的抽样验收

恢复普通执行权限后，从同一隔离项目的 8/8 候选检查点继续，没有重跑已完成单集：

- 2 个跨集身份线索组件包、14 个首轮身份与视觉形态案件、4 个有限二轮复查案件全部完成；97 个候选归并为 63 个实体和 71 项正式视觉资产，待确认项为 0。
- 45 条世界观事实分 2 页完成综合，并通过正式校验与提交。
- 视觉规格真实生成并持久化 24/71 项，覆盖全部 20 项角色和前 4 项群演；第 25 项开始后按用户要求主动停止长跑。24 个 staging 结果均可恢复，停止后已通过项目租约协议清理执行状态，无流水线锁、事务日志或执行锁残留。
- 本轮没有继续生成剩余 47 项视觉规格，因此没有构建正式工作簿、正式出图队列、主图生成回执或图库三视图衍生回执；先前主图与三视图仍属于旁路实物验收，正式软件业务闭环状态保持“部分通过”。

恢复执行额外暴露并修复两项真实缺陷：

1. 全部为 `unspecified` 的基准视觉形态可能返回空 `supportingEvidenceIds`，而失败后的第二次尝试收到完全相同的提示。身份/视觉 Skill 现已明确每层证据数组必须非空，并要求全 `unspecified` 基准形态保留可追溯原文；第二次尝试同时携带有界的本地校验反馈。原失败案件随后首次通过，后续首轮与二轮案件全部完成。
2. v3 项目布局把锁、事务和业务暂存统一放入 `.runtime`，旧事务保护逻辑按首段路径判断，错误地把整个 `.runtime` 视为协议状态，导致视觉规格首项写回报“事务目标与协议状态重叠”。Node/Python 协议现只拒绝真实事务日志、事务暂存根和事务锁的精确路径或后代，允许 `.runtime/staging/visual-specs` 等兄弟业务状态。

针对新增修复的回归结果：提示/Skill/身份消解 25/25、Python 事务协议 22/22、Node 事务协议 20/20、视觉规格 14/14 均通过。真实恢复运行连续提交 24 项视觉规格，验证了 v3 事务路径修复不只在单元测试中成立。

### 单资产正式下游闭环补测

按“测试即可，不必跑完全部资产”的要求，没有继续补齐剩余 47 项视觉规格，而是从真实盲测结果中抽取 `CHAR-001-EP1`（沈砚／灰雀）建立最小合法隔离项目，并把此前真实生成的主图、三视图首版和单点修订版作为 worker 输出接入正式生产协议。验收摘要位于 `.test-run/downstream-business-loop-acceptance/downstream-acceptance.json`。

- 正式校验输入共 15 个，工作簿通过生产脚本生成并由外部工作簿解析器回读；回读资产数为 1。正式队列由该工作簿注册信息建立，队列为 1/1，内置风格为 `cg`。
- 主图任务实际经过执行租约、队列 claim、断点恢复到 `write_receipt`、worker receipt、ImageGen 实际提示词证据、完成回执和队列耗尽检查。输出为 1024×1536 PNG，SHA-256 `743de9b2e3cb4ed9c6e1d0d6e776be7701eb5fba29b27d02a5d9dedbe92e8998`。
- 图库使用正式 `character-turnaround` v1 衍生入口从主图创建三视图首版，再以保留衍生预设的返修入口创建单点修订版。首版和最终版均经过 claim、worker receipt、实际提示词证据、完成回执及批次耗尽检查；最终版为 1672×941 PNG，SHA-256 `4261baade15b8485d9860eec8fe7847a6f96070856c5ce88c8e94cf8d07edd71`。
- 图库最终可读取 1 个角色资产的 3 个不可变版本；角色主图仍是 `primary`，最新三视图以 `turnaround`／`character-turnaround` 成员展示。三份图库 blob 均按原始字节复核，存储布局完成 v3 迁移，结束后无执行锁、流水线锁、worker receipt、prompt evidence 或事务日志残留。
- 下游相关回归共 29 项：工作簿往返、主图回执、图库返修端到端、三视图衍生服务和项目布局迁移全部通过，0 失败。

因此需要区分两个结论：完整 71 资产项目仍是 24/71 视觉规格的可恢复中间状态；但“正式工作簿 → 正式队列 → 主图生成回执 → 角色三视图衍生 → 三视图修订 → 图库可见”的软件业务能力，已经在真实剧本资产和真实 PNG 上完成单资产闭环验证，不再只是旁路出图证明。
