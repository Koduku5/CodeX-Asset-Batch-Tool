# 剧本到正式累计资产：新引擎实际调用链

页面仍显示“剧本切分 → 资产分析 → 世界观总览 → 资产设定 → Excel 制表”。本页说明前两个阶段如何由新引擎实现，以及正式累计 JSON 如何继续服务现有下游。

## 公开入口与内部阶段

| 页面/公开动作 | 当前实现 | 正式副作用 |
|---|---|---|
| 剧本切分 / `split` / `run-split-stage` | `asset_engine.py <project> prepare` | 写来源 manifest、兼容阅读进度和新引擎 run manifest；不写单集原文、分场、Packet 或 Prompt 文件 |
| 资产分析 / `analyze-screenplay` / `run-analysis-stage` | `asset-extraction-action.mjs` 调度 Clause-Scoped Wire V3 与本地引擎阶段 | 完成后发布五类累计 JSON、世界事实、逐集正式结果、别名账本和待确认记录 |
| 世界观总览 | 现有分页与总览动作 | 读取 `累计记录/世界观记录.json`，不读取 DuckDB |
| 资产设定 | 现有视觉规格动作 | 只回填累计记录的 `productionNotes` 与 `inferenceBasis` |
| Excel 制表及出图 | 现有校验、注册、队列和出图动作 | 继续只消费正式累计 JSON 和现有 receipt |

## 新引擎纵向链路

1. `prepare`：直接读取项目 `剧本` 目录中的 DOCX、Markdown 和 TXT；确定性解析集、场、标题、动作、对白、说话人、位置、时间、可见性与稳定 block ID；处理重复/缺失集号及多文件连续重编号；生成稳定 Scene Packet 和确定性 run ID。
2. `observation`：本地把稳定 Block 编译为无损 Clause/Event/Argument 与 Parser/Local Assertion；Agent 按唯一的 `observation_delta_v3` 返回开放语义原子、事件级 Appearance 和 scoped Assertion。确定性 Resolver 统一仲裁后才派生 Appearance；完整 Block evidence、scene、顺序、coverage 和陈述文本仍由本地恢复。Event/Subject 越界、旧 Wire、冲突、空证据、错误 Packet 或悬空引用都会失败关闭，语义跨度、Assertion、Resolution、派生 Appearance 与回执在同一 DuckDB 事务提交。
3. `exclusion-audit`：复查被误排除的可见本体，合法 promotion 回到账本，同时保留原 exclusion 与 promotion 来源。
4. `identity`：增量计算所有兼容 subject pair；RapidFuzz、Splink 与确定性规则产生特征，NetworkX 只组连通组件，Agent 只处理歧义组件，CP-SAT 统一执行 must-link/cannot-link/硬冲突分区，并审计完全异名链。
5. `visual-form`：在实体内部对全部 appearance 分区。稳定服装、身体、结构或空间布局差异可拆形态；姿势、光照、普通手持、临时污损与轻微状态不拆；mentioned/voice-only 进入 nonvisual sentinel。
6. `production`：按 token 预算和关系组件小批处理，互斥路由到 character、creature、extra、scene、prop 或带原因排除。可见实例事实不会因合并制作而删除。
7. `review`：身份、形态和制作歧义按组件生成客户可判断的案件。简单决定映射旧四种决定；复杂组件只接受服务端预先保存的 `caseOptionId`。
8. `publish`：把最终 `(entity, form, route)` 投影为现有五类累计记录、逐集实际引用、世界事实、编号沿革、别名账本和待确认记录。新引擎内部字段不进入累计 JSON。

## 并发、恢复与规则绑定

- Scene Packet Agent 调用使用自适应并发池；验收固定并发 3。
- Agent 调用可并发，DuckDB 提交通过进程内队列串行执行。
- 每份回执绑定 `inputSha256`；提交前重新编译输入并核对。Observation 固定使用 Input View 6、Wire 3、Clause Evidence 2，不存在运行时旧 Wire 兼容分支。
- 每个兼容 pair 最终必须具有 `SAME / DIFFERENT / RELATED / HUMAN` 审计终态，不使用 Top-K 截断。
- 暂停保留已提交回执、pair、checkpoint 和计时；恢复只处理未提交或指纹失效项。
- Supervisor 的 Pause 会先原子关闭新 episode ticket、category retry 与 merge claim admission；项目 merge claim 每次只在 control lock 内做一次 lifecycle/admission 复验与非阻塞获取，受争用时在锁外等待后重新复验，因此 admission 后没有可穿越 Pause 的 claim 窗口，也不会用 claim 等待垄断 run control。已经持有精确 admission/claim 的 turn、reducer 和 commit 可以排空并保存，活动 lease 全部终态后才显示 `paused`。Continue 保留同一 run、来源、固定块计划、checkpoint、predecessor 与 partition，原子增加 fence epoch 并生成新的 execution ID。
- 进程重启通过 `身份消解/运行.json`、episode/category attempt、merge execution receipt、固定块、predecessor 与 partition 链重建 readiness。`阅读进度.json` 的 `phase` 不是 DAG 调度 authority；`claimed` 明确表示 Agent 尚未提交，可在 Continue 后重绑，`turn_started` 表示提交结果未知并禁止盲目重放，`turn_returned` 进入 exact reducer/retry，reducer 验证后的 `reduced` receipt 可由新 epoch 直接接续而不再调用 Agent 或创建 Agent claim，旧 operation 仍不能跨 fence 发布 partition。pause/continue/cancel 命令只返回 run authority receipt；operation ledger 保存各命令原 revision 的完整 receipt，稍后重放不会混入当前 DAG 投影或误报当前可变态。
- 新引擎运行清单固定 `ka-episode-asset-analysis`、全部 Observation references 与 `ka-world-overview-synthesis` 的完整 bundle SHA。

## 存储边界

新引擎内部状态只在：

```text
cache/asset-engine/
├─ state/run.json
├─ state/evidence.duckdb
├─ state/evidence-fts.sqlite3
├─ review/cases.json
├─ review/decisions.json
└─ runtime/
```

正式数据只在 `cache/screenplay`：

```text
元数据/                 来源 manifest 与阅读进度
单集正式结果/           定稿后每集实际引用的正式累计资产
累计记录/               世界观及角色/生物/群演/场景/道具 JSON、编号沿革
身份消解/账本/          正式别名称呼账本
待确认/                 当前人工确认记录
世界观/ 视觉规格/ 出图/ 交付/   现有下游状态
```

`cache/asset-engine` 不保存正式累计副本；`cache/asset-engine/published` 不存在。单集正式结果不是 Observation 输入或恢复 checkpoint。

## 人工确认与失败关闭

- 旧项目的逐候选 `independent / merge / new_form / exclude` 记录仍可 save、undo、finalize。
- 新案件提交 `reviewCaseId + caseOptionId`；客户端不能上传任意变更集，服务端从已保存案件确定性应用决定并重新发布。
- 来源 manifest、世界观 fingerprint 与 decision revision 继续执行 CAS。
- 待确认未清零时，视觉规格、Excel 和出图继续阻断。
- 已存在视觉规格、Excel、注册资产或出图状态时，重新分析不得覆盖累计资产，必须失败关闭。

## 已删除的运行时

旧 `extract_screenplay.py`、单集候选写入、旧 Observation Wire、semantic bridge、coreference case、residual round、旧 shadow 及其 Prompt、合同、脚本和两项专用 Skill 已从运行时代码删除。Clause-Scoped Observation 没有 UI 开关、项目开关或旧 Receipt 适配器；需要恢复只能回滚 Git 检查点。
