# Asset Evidence Compiler V4：当前实现与启用门槛

本文记录仓库中已经存在的 V4 实现、当前运行边界和默认切换前仍必须完成的验证。它不是性能结果报告，也不表示 V4 已成为生产默认值。设计背景见[绿地资产提取架构](asset-evidence-compiler-architecture.md)，验收指标见[资产证据编译器验收标准](asset-evidence-compiler-acceptance.md)。

当前结论：V4 基础设施、Dense Typed Pair、商图求解和本地后处理已经进入代码；默认开关仍是 `v3`，`cacheFirstPrompt` 默认关闭。`v4-shadow` 和 `v4` 都要求常驻 Resolver，禁止静默回退 one-shot。Live Gold、Cache-First 配对 A/B、60 集全链基准和完整故障矩阵尚未完成，因此不得把 V4 描述为已验收或已默认。

## 1. 当前架构

```mermaid
flowchart TB
    UI["React UI / analyze-screenplay"] --> WORKER["Node Codex Worker"]
    WORKER --> FLAGS["assetEngineVersion<br/>v3 | v4-shadow | v4<br/>cacheFirstPrompt 独立开关"]

    FLAGS -->|v3，当前默认| ONE["兼容 one-shot 协调路径"]
    FLAGS -->|v4-shadow / v4| POOL["Codex Agent Pool<br/>每个 Item 新建独立 Thread"]
    POOL --> PROMPT["Cache-First Envelope（可选）<br/>静态 Skill / Contract 在前<br/>动态任务输入在后"]
    PROMPT --> RECEIPT["Agent JSON Receipt<br/>真实 nullable usage / retry telemetry"]

    RECEIPT --> CLIENT["Node JSONL RPC Client<br/>最多 6 个在途请求"]
    CLIENT --> RES["每分析任务一个常驻 Python Resolver<br/>串行调度、唯一数据库写者"]
    RES --> SPOOL["原始 Receipt 原子 Spool<br/>run / stage / item / input / payload SHA"]
    RES --> DUCK["Run-local DuckDB<br/>权威事实、Typed Pair、Audit、Outbox"]
    DUCK --> FTS["SQLite FTS5 派生索引<br/>commit_seq 对账 / 可重建"]

    DUCK --> PAIR["同域全量缺失 Pair 流<br/>SQL anti-join / 100,000 行 Chunk"]
    PAIR --> RF["RapidFuzz cpdist float64<br/>local-rules-v3 同批评分"]
    RF --> EDGE["SQL 过滤候选边<br/>不把 AUTO_DIFFERENT 全矩阵搬入 Python"]
    EDGE --> UF["MUST_LINK Union-Find 收缩<br/>CANNOT_LINK 冲突预检"]
    UF --> CPSAT["商图 CP-SAT<br/>单 worker / 仅 OPTIMAL 可物化"]

    CPSAT --> VIS["本地 Visual Form 规则"]
    VIS --> PROD["本地 Production 五路互斥路由"]
    PROD --> LOCALPUB["Run-local publication"]
    LOCALPUB -->|v4-shadow| SHADOW["Shadow checkpoint<br/>不写公开投影，不切 active pointer"]
    LOCALPUB -->|v4| FORMAL["兼容正式投影"]
    FORMAL --> ACTIVE["active-run.json 最后切换"]

    DUCK -. 离线实验输入 .-> SPLINK["Splink Shadow / Prototype<br/>不参与在线真值"]
```

V4 没有通过削减上下文、减少 Pair、降低模型或增加并发来换速度。Observation 和 Identity 仍是 Agent 阶段；Exclusion、Visual Form 和 Production 仍由本地确定性逻辑处理。在线身份评分继续使用 `local-rules-v3`，Splink 不在在线提交、组件构建或实体物化链路中。

## 2. 三态引擎开关与发布边界

引擎策略由 `KA_ASSET_ENGINE_VERSION` 传入，严格只接受以下三个值。缺省值是 `v3`；重复或非法环境变量会 fail closed。

| 值 | Resolver | 发布行为 | 当前用途 |
|---|---|---|---|
| `v3` | 不启动常驻进程；每个业务操作走兼容 one-shot | 正式发布；同步路径中的 `barrier/cancel/shutdown` 是协调层 no-op | 当前默认和回滚入口 |
| `v4-shadow` | 必须启动常驻 Resolver；不可回退 one-shot | 强制 `{ "mode": "shadow" }`；只写 Run-local publication 和 `shadow-published` checkpoint | Gold Diff、语义 Diff、性能 Diff |
| `v4` | 必须启动常驻 Resolver；不可回退 one-shot | 允许正式兼容投影，并在全部持久化步骤后切换 active pointer | 显式实验渠道；尚非默认 |

这里的 `v3` 是“当前兼容 one-shot 协调路径”的名称，不是仓库中已经移除的历史 V3 引擎的字节级副本。V4 模式的握手或 RPC 不可用时会直接失败，不会在未知提交边界上用 one-shot 重放 mutation。

Prompt 顺序由独立环境变量 `KA_ASSET_CACHE_FIRST_PROMPT=0|1` 控制，默认 `0`。它不随 `assetEngineVersion` 自动开启；因此可以分别验证 Resolver/Pair 改造和 Prompt 顺序改造。

## 3. Cache-First Agent Envelope

开启 `cacheFirstPrompt` 后，宿主按稳定顺序装填 `SKILL.md` 和 references，并生成以下结构：

```text
CACHE_FIRST_CLOSED_NATIVE_SKILL_TASK_BOUNDARY
<native-skill-resources-json>
  SKILL.md，然后按资源名稳定排序的 references
</native-skill-resources-json>
<stable-task-contract>
  固定任务规则、Wire Contract 和输入标记
</stable-task-contract>
<task-input>
  当前 Packet 或 Identity Component
</task-input>
```

已经实现的约束：

- 每个 Agent Item 仍执行 `startThread()`，不复用对话状态；复用目标仅是相同字节前缀。
- SDK `outputSchema` 仍作为独立参数传递，没有拼接进动态任务 JSON。
- 开关关闭时保留原有封闭式 Prompt 顺序，便于配对比较和回滚。
- `turn.completed` usage 被规范化为 `input_tokens`、`cached_input_tokens`、`cache_write_input_tokens`、`output_tokens` 和 `reasoning_output_tokens`；SDK 未提供的字段保存为 `null`，实测零值才保存为 `0`。
- 每个 Item 保存 Agent wall time、stream/adaptive retry 次数与原因；adaptive retry 的所有尝试都计入累计 Agent 时间。

尚未完成的启用条件是固定 Gold 上的 Live 配对 A/B。必须证明输出精度不退化、Agent 调用数不增加，并用真实 usage 事件证明缓存命中或工作量改善；仅靠离线 Prompt 字符串相等测试不能默认开启该开关。

## 4. 常驻 Resolver 与同步 Commit 妥协

`asset_engine.py serve` 为每次资产分析启动一个 JSONL 子进程。协议版本为 `asset-resolver-v1`，请求字段为 `requestId/op/stage/itemId/inputSha256/payload`，支持：

```text
prepare | status | list | inputs | input | commit | barrier
advance | materialize | publish | cancel | shutdown
```

Resolver 首次打开当前 Run 时缓存 compilation、Run manifest、paths 和一个 `EvidenceStore`。既有 pipeline 函数仍是唯一业务实现；服务只在同步调用期间租用 `_open_current`，屏蔽业务函数末尾的临时 `store.close()`，在 reset、shutdown 或 EOF 时才真正关闭连接。Node 端允许最多六个在途 RPC，Python 端始终串行执行，因此 DuckDB 只有一个写者。

每个普通请求执行 source/rule 的规范路径、文件大小和 `mtime_ns` cheap guard。每个 `barrier` 和 `publish` 都重新编译剧本、重新快照规则并核对完整 Run fingerprint；变化时将请求失败关闭。阶段 barrier 还要求：

- 阶段清单不存在 `PENDING` Item；
- SQLite FTS 已执行 `ensure_fts_current()`；
- SQLite applied `commit_seq` 等于 DuckDB authoritative `commit_seq`。

取消时，Node 先请求 `cancel` 和 `shutdown`；若串行核心操作阻塞，三秒 grace 后强制终止整个子进程树。Resolver 按 op 聚合请求数、失败数和 wall time，并在 barrier/shutdown 原子写入 Run-local `runtime/timings.json`，不会为每个请求单独 fsync。

当前 commit 是有意保守的同步实现：

- 返回状态是 `committed`，不是 `accepted`；
- 没有 `ticketId`、后台 commit worker 或异步 `commit_state` 事件；
- `commit_stage_item` 会先把原始 Agent 回执原子写到 `receipts/<stage>/<item>.<payloadSha256>.json`，其中绑定 run、stage、item、input SHA 和 payload SHA，然后才执行 Schema、证据、coverage 和数据库验证；
- 确定性非法回执保留原文并 fail closed，不会自动再次调用 Agent 掩盖同一输入上的验证错误；
- 下次分析可以读取匹配输入指纹的 durable receipt 并本地重放，但同一任务内的 Resolver 自动重启和 ticket 续跑尚未实现。

这满足“常驻单写、避免重复启动、保持提交正确性”的第一版边界，但不等价于计划中的完全异步 Commit Queue。

## 5. Run Isolation、Shadow 与 Active Pointer

新 Run 使用以下实际目录：

```text
cache/asset-engine/
  state/
    current-run.json
    active-run.json
    runs/
      <runId>/
        run.json
        evidence.duckdb
        evidence-fts.sqlite3
        receipts/
        publication/
        review/
        runtime/
          timings.json
        benchmark-report.json
```

`current-run.json` 指向当前内部工作 Run，`active-run.json` 是已接受正式发布的提交标记。新 Run 不会原地重写旧 Run 数据库。旧 cache schema 仍有只读路径；legacy Pair 也能通过兼容视图读取，但 legacy-only Run 不能绕过 V4 typed identity seal 直接续写成新的 V4 正式 Run。

正式发布先完成 Run-local bundle、Run-local 正式投影、公开兼容投影和 DuckDB `published` checkpoint，最后按 `current-run.json → active-run.json` 顺序原子切换指针。`v4-shadow` 只生成 Run-local publication 和独立 `shadow-published` checkpoint，不更新 `published_run_id`、公开兼容投影或 active pointer。

需要明确的文件系统边界：公开兼容投影包含多个文件，本身不是目录级原子事务；`active-run.json` 是识别已接受 Run 的最终提交标记。遵守 active pointer 的读取方可避免把中途文件视为新发布，忽略该指针的旧读取方仍可能暴露崩溃窗口。正式 publish 也会在检测到视觉规格、Excel、出图或交付状态时阻止不安全覆盖。

## 6. DuckDB 权威状态与 FTS Outbox

DuckDB 保存权威 blocks、facts、local subjects、receipts 和单调递增的 `commit_seq`。同一个 DuckDB 事务把待索引 evidence/surface 写入 `fts_outbox`；SQLite FTS5 只是派生投影。

当前实现具备：

- 常驻复用一个 SQLite connection；同一 `commit_seq` 的 evidence/surface 使用 `executemany` 并在一个 SQLite transaction 中提交；
- SQLite `fts_meta.commit_seq` 只在该批全部写入后推进；
- DuckDB 已提交而 SQLite 未提交时，重启后从 outbox 幂等追平；
- SQLite 主文件、WAL 或 SHM 损坏时删除派生投影，并从 DuckDB blocks、facts、local subjects 和 aliases 全量重建；
- SQLite 已确认的 outbox 行可删除，重建不依赖历史 outbox；
- Resolver barrier 再次证明 SQLite sequence 与 DuckDB authoritative sequence 相等。

FTS 命中只用于证据扩展和 exact surface 查询，不能创建 Pair、决定 SAME 或改变全量 Pair 覆盖。

## 7. Dense Typed Pair 与单 Pass 评分

V4 新 Run 的热路径只写 `pair_features_v4`，不再同步复制同一 O(n²) 矩阵到 JSON `pair_features`。实际 typed 列包括 domain、exact/alias/identity/relation overlap、RapidFuzz ratio/WRatio/partial ratio、Jaro-Winkler、共同后缀、同场、集距、概率、权重、terminal state，以及 scoring/input/schema version。规范化 surface 保存在 `local_subjects`，不会在每条 Pair 中重复。

Pair 计算流程为：

1. DuckDB 临时表生成同域缺失端点；Packet 增量覆盖 `new × prior` 和 `new × new`，并对 typed ledger 做 anti-join，不把既有 Pair 读成 Python `set`。
2. 只加载候选端点的 O(subjects) 记录，并对每个 Subject 执行一次 Pair 专用规范化。
3. 默认每 100,000 Pair 一批，首版硬上限同为 100,000（配置只能下调），RapidFuzz `cpdist` 以 `float64` 计算四类字符串分数；当前保持单 worker，没有用提高并行度达标。
4. 同一批立即执行不改阈值的 `local-rules-v3`，并在同一个 DuckDB 事务写入 typed features、`pair_scores` 和 `pair_audit`。
5. Identity 封账只补齐缺失 Pair并做 SQL 校验，不重新构建全量特征矩阵；`pair_scores` 从 typed ledger 投影，不再重算特征。

封账检查包括同域期望数量 `Σ n_domain(n_domain-1)/2`、唯一键、`left < right`、端点存在、domain 一致、scoring version，以及 typed/audit 双向 anti-join。实体物化后再用 DuckDB `UPDATE ... FROM` 把每个兼容 Pair 封为 `SAME/DIFFERENT/RELATED/HUMAN`；缺失、重复、跨域或无终态都会阻止发布。

`pair_features_compat` 是冷路径 SQL View：优先把 typed 列动态重建为旧 JSON 诊断形状，并 `UNION ALL` 尚未迁移的 legacy-only 行。新 V4 Run 不写旧 JSON 镜像；组件构建仍保留 legacy table 的只读 fallback。

在线链路没有 Top-K、ANN、blocking 或只保留高分边。`AUTO_DIFFERENT` 仍完整保留在 typed/audit ledger；进入 Python 前，DuckDB 只筛出 `AUTO_SAME`、`AMBIGUOUS` 及 RELATED/containment 的精确候选上界，避免搬运默认不同矩阵。Splink 只存在于 prototype/离线实验路径，在线 scoring 明确报告 `splink_prediction_count = 0`。

## 8. 组件、Solver 与批量后处理

确定性 `AUTO_SAME/MUST_LINK` 先经 Union-Find 收缩为等价类；如果 `CANNOT_LINK` 两端落入同一闭包，立即生成明确冲突并失败。类内权重成为常数，类间权重汇总到商图，CANNOT 约束下推到 supernode 后才创建 CP-SAT 模型。

当前 CP-SAT 设置为单 worker、每组件十秒上限。只有 `OPTIMAL` 被物化；`FEASIBLE/UNKNOWN` 会携带一个不含 provisional clusters 的 `PartitionNotOptimalError` 并阻止发布，不会静默接受超时相关分区。无论求解成功还是非最优失败，`solver_runs` 都保存 status、objective、best bound、wall time、deterministic time、conflicts 和 branches，便于恢复诊断与性能审计。NetworkX 仍用于候选组件、证据路径和解释层，不承担确定性 MUST_LINK 收缩。

后处理已经把 dossier 和物化接口改为批量/内存路径：

- Component member documents 按一组 member IDs 批量读取，避免逐 Subject N+1；
- Visual/Production 所需 entity、membership、appearance、fact、relation、form 和 block 数据按 Run 批量装载后分组；
- Entity、Form 和 Production materializer 可以直接接收按 ID 索引的 `Mapping`，并严格校验 mapping key 与 payload ID；文件/glob 接口只保留给兼容 CLI 和测试；
- Visual Form 与 Production 的正式物化使用本地 receipt builder，不调用 Agent；Production 保持五路互斥和 suppression 语义。

尚未完成的是“非 OPTIMAL 自动转为可继续操作的 unresolved review”产品流程。当前 fail-closed 行为和持久化 solver failure 指标保证不会误发布且可诊断，但仍缺少人工选择、恢复物化和 UI 解释闭环。

## 9. 已有自动化覆盖

根 `npm test` 已包含 `engine/asset_evidence_compiler/tests`，避免 Python 核心测试脱离标准 CI。当前仓库已有以下定向覆盖：

- Cache-First 前缀稳定性、每 Item 新 Thread、usage 缺失为 `null`、retry telemetry；
- 三态引擎策略、Shadow payload 双层强制、V4 禁止 one-shot fallback；
- 真实 `asset_engine.py serve` 子进程 ready/shutdown 握手、常驻 compilation/store 复用、cheap/full fingerprint guard、barrier、FTS sequence、同步 commit SHA 绑定、metrics；
- DuckDB commit 后 FTS 未提交的重启追平、权威表重建和 SQLite 损坏恢复；
- Run ID 路径安全、active pointer 最后写、内存 materializer key 校验、legacy Pair compat view；
- Typed Pair 覆盖、typed/compat 特征一致、Pair terminal seal、实体/形态/制作后处理与正式 publisher。

这些测试证明实现不变量，不替代真实 Corpus 的精度和性能验收。

## 10. 默认启用前的测试与故障门槛

以下项目是发布门槛，当前不能标记为已完成：

| 层级 | 必须完成的验证 | 通过条件 |
|---|---|---|
| 离线 Replay | 固定八集 Gold 与固定 Observation/Identity receipts；冷/热重复运行 | Pair、Entity、Form、Asset、Review、Alias、Evidence、正式 JSON Semantic Digest 不退化；恢复 Digest 与 clean run 一致 |
| Live Prompt A/B | 相同模型、reasoning、并发下随机交替旧顺序与 Cache-First | 每项 Gold 指标不退化；Agent 调用数不增加；真实 token/cached token/Agent 秒可审计 |
| Identity A/B | 固定已提交 Observation，对比旧/新 Pair 与 Solver | 错误合并为零；所有兼容 Pair 有终态；八集人工组件为零；任何 FEASIBLE/UNKNOWN 不得进入正式实体 |
| 规模 Replay | 固定 8/30/60/120 集 Corpus | 报告 Pair rows/s、RSS、数据库体积、FTS、Solver 和总墙钟；本地主要阶段 p95 不得相对基线退化超过允许噪声带 |
| 60 集 Live | 相同模型、reasoning、Agent 并发和 SDK 限额的多次完整运行 | 满足既定 40 分钟目标与最慢运行上限；Agent 调用数、累计秒和 token 不增加 |
| 下游兼容 | 正式 JSON → 视觉规格 → Excel → 队列 → 图库 | 旧合同、资产 ID、已有视觉规格、登记和出图状态均受保护 |

精度硬门槛仍是：视觉制作资产召回 100%，mention-only/voice-only 误产为零，身份错误合并为零，五类重复为零，evidence/block coverage 100%，每个 Local Subject 恰属一个 Entity，每个 Appearance 恰属一个 Form，且 Entity pair、B-cubed、Form pair、Production set/category、Exclusion 任一指标都不得低于 Current Gold Baseline。

必须补齐的故障注入至少包括：

- Receipt spool 完成后、验证前崩溃；
- DuckDB transaction 中崩溃；
- DuckDB 已提交、FTS 未提交；
- Pair typed features 写入过程中故障；
- Resolver 中途退出、重复 commit 和 durable receipt 重放；
- 429、SDK 超时、取消、Pause/Resume；
- source/rule 在普通请求间和 barrier/publish 前变化；
- Run-local publication 完成但 active pointer 尚未切换；
- SQLite 主文件/WAL/SHM 损坏；
- CP-SAT FEASIBLE、UNKNOWN 和 MUST/CANNOT 硬冲突。

任何错误合并、视觉资产漏召回、非视觉误产、coverage 不满、Pair seal 失败、五类重复、下游合同失败、恢复 Digest 不一致、连续性能退化或 Agent 工作量增加，都阻止默认切换并要求把引擎策略恢复为 `v3`。回滚只切开关和 accepted Run pointer，不删除失败 Run，也不覆盖已经进入视觉规格、Excel、出图或图库的下游状态。

## 11. 尚未完成与禁止超额宣称

在补齐以下事项前，V4 只能用于开发、测试或显式 Shadow：

- 八集 Corpus 的双人独立标注、冲突裁决和机器可读 Gold 尚未完成；当前历史输出不能反向定义为 Gold。
- Cache-First 的 Live Gold 配对 A/B、真实 cache token 收益和稳定性结论尚未完成；开关必须保持独立且默认关闭。
- 30/60/120 集规模曲线和至少一个 60 集真实项目的多次完整 Live 运行尚未完成；不得写入未经测量的加速比、p50、p95、RSS 或数据库体积结论。
- 异步 `accepted/ticketId/commit_state`、后台 commit queue、同任务 Resolver 自动重启和跨重启 metrics 累计尚未实现。
- CP-SAT 非 OPTIMAL 的 solver 指标已经持久化，但 unresolved review 案件、人工决策、恢复物化和 UI 解释流程尚未实现；当前行为是 fail closed。
- 完整 Fault Schedule、Pause/Resume 恢复、publish 中途崩溃矩阵和下游端到端回归尚未全部执行。
- Splink 离线 Gold 校准、precision/recall/ROC 报告仍是独立实验工作；它不得直接替换 `local-rules-v3`、硬约束或 CP-SAT。
- 公开多文件兼容投影仍依赖 active pointer 作为最终接受标记；所有新读取方都应遵守该指针。

只有同时通过绝对精度门槛和相对当前基线非劣化门槛，才允许把 `KA_ASSET_ENGINE_VERSION` 的产品默认值从 `v3` 改为 `v4`。完成代码合并或单元测试通过本身不构成默认切换授权。
