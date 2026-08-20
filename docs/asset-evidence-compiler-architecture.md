# Asset Evidence Compiler：绿地资产提取架构

> V4 当前实现、三态开关、已知妥协和默认启用门槛以 [Asset Evidence Compiler V4 实现文档](asset-evidence-compiler-v4.md) 为准。本文保留绿地设计背景；与实现文档不一致的在线 Splink、视觉 Agent/CP-SAT 或发布描述不代表当前运行行为。V4 在线身份真值使用 Dense Typed Pair、`local-rules-v3`、硬约束和 CP-SAT；Splink 仅保留为离线 Shadow/Prototype，不参与在线 Pair 终态或聚类。

## 1. 决策

本架构不扩展既有的“单集候选 → 跨集召回案件 → Agent 分区 → 视觉案件”流水线。旧实现只保留为：

- 剧本导入和稳定 `blockId` 的输入兼容层；
- 注册资产表、Excel、图片队列的输出兼容层；
- 八集盲测金标和旧运行耗时的评测基线。

新的中间表示、存储、实体消解、视觉形态划分和人工确认协议均独立实现。正式切换前，新引擎不得写入旧累计资产、注册表、Excel 或图片队列。

## 2. 必须满足的产品约束

1. 只把剧本中实际形成视觉呈现、并需要独立稳定参考目标的对象编译为制作资产。
2. 五条制作路线互斥：角色、生物、群演、场景、道具。同一交付目标不得跨路线重复。
3. 身份和视觉形态是两个独立问题。同一实体的不同完整造型、稳定伪装、变身或结构状态必须保留为不同制作资产。
4. 只被提及、听见或登记但没有本体视觉呈现的 NPC 不生成制作资产；其身份事实仍可保留，供后续别名连接。
5. 剧本事实、视觉事实和设计提案分层保存。设计补全不得反写为剧本事实。
6. 所有原文块都有处理状态，所有局部主体记录和两两比较都有终态；不允许通过 Top-K、包上限或静默截断换取速度。
7. 60 集目标总墙钟时间约 40 分钟；性能验收必须同时报告墙钟时间、Agent 累计工作时间和各阶段关键路径，不能用提高并发掩盖单任务浪费。
8. 人工确认应压缩到不超过 10 个真正存在多解的歧义组件，而不是把大量成对问题伪装成少量页面。

## 3. 开源组件的原生职责

| 组件 | 原生职责 | 明确不负责 |
|---|---|---|
| DuckDB | 证据仓库、微批计算、全量 pair 特征、评测与时间分析 | 多进程直接争抢同一文件写入 |
| Splink | 离线 Gold 校准、precision/recall/ROC 与 Shadow 实验 | 在线 Pair 评分、硬约束、剧情事实提取、最终聚类真相 |
| RapidFuzz | 名称、称谓、型号、视觉短语的批量相似度特征 | 单独执行 SAME |
| NetworkX | 异构证据图、连通分量、冲突路径、图邻域特征 | 作为唯一事实存储 |
| OR-Tools CP-SAT | 带 MUST/CANNOT 和类型/时序约束的最优一致分区 | 从剧本文字推断身份 |
| SQLite FTS5 | 为歧义边按原文检索证据窗口 | 决定是否允许某一对进入比较 |

整个解析与消解内核使用一个长期运行的 Python resolver 进程承载以上库。现有 Node 服务只负责生命周期、Codex SDK 调用和最终兼容适配，避免每个案件启动一次 Python，也避免在 Node 与 Python 之间来回搬运整张图。

## 4. 新的全流程

```text
剧本文件
  │
  ▼
确定性结构编译器
  │  episode / scene / heading / action / dialogue / speaker / blockId
  ▼
场景包工作队列 ────────────────┐
  │                            │ 多集、多包并行；每个调用独立
  ▼                            │
Observation Extractor Agent    │
  │                            │
  └── 原子事实回执 ─────────────┘
              │
              ▼
单写入协调器 → DuckDB 证据仓库 → SQLite FTS5 证据镜像
              │
              ▼
全量兼容域 pair 计算
  RapidFuzz float64 特征 + local-rules-v3 单 Pass 评分
              │
              ▼
确定性硬约束 + NetworkX 歧义组件
              │
        仅中间概率/冲突组件
              ▼
Evidence Adjudicator Agent
              │
              ▼
CP-SAT 一致分区与多解检测
              │
      ┌───────┴────────┐
      ▼                ▼
实体分区          <=10 人工歧义组件
      │
      ▼
实体内 appearance 全量比较
      │  visual facts + change events + temporal constraints
      ▼
本地 Visual Form 规则与状态机
      │
      ▼
制作资产判定与五路线分类
      │
      ├── 剧本事实编译
      ├── baseDesignInput
      └── formDesignInput
              │
              ▼
角色/资产设计 Agent（仅设计空间）
              │
              ▼
兼容适配器 → 注册资产表 / Excel / 图片队列
```

## 5. 确定性结构编译器

结构编译器不判断资产，只生成不可变文本坐标：

```json
{
  "episodeId": "EP001",
  "sceneId": "EP001-S001",
  "blockId": "EP001-S001-B004",
  "blockType": "dialogue",
  "speaker": "周小满",
  "rawText": "我替灰雀付。",
  "previousBlockId": "EP001-S001-B003",
  "nextBlockId": "EP001-S001-B005"
}
```

场景标题、动作、对白和说话人必须保留。场景包由连续完整场组成，不能从场中间截断；超过 SDK 输入预算时按场切包。不同集和不同包使用独立 Agent 调用，不共享会话状态。

## 6. Observation Extractor：只提取观察，不直接生产资产

一次场景包调用同时输出以下原子记录，不生成跨集实体、资产 ID 或案件包：

- `mention`：原文表面称呼及其指向范围；
- `presence`：本体是否直接、经清晰媒介、仅声音或仅提及出现；
- `production_signal`：是否存在独立稳定参考需求及直接证据；
- `visual_fact`：外观、解剖、结构、材质、颜色、布局等可比较事实；
- `identity_fact`：别名、否认、揭示、直接称呼、职业/关系身份；
- `relation_fact`：施事、受事、持有、转移、同场、空间关系；
- `change_event`：换装、伪装、变身、展开、损毁重构、场景结构变化；
- `world_fact`：跨场景稳定成立或具有明确阶段边界的世界规则；
- `exclusion`：容易误判但不形成独立制作资产的对象；
- `coverage`：每个 blockId 的 `processed` 或 `unresolved` 状态。

局部记录必须保留原文措辞和证据 ID。Agent 可以不确定，但不能省略；不确定项写入 `unresolved_observation`，由后续证据处理，而不是立即生成人工问题。

## 7. DuckDB 证据仓库与单写入协调器

所有 Agent 工作线程只返回回执，不直接写数据库。resolver 进程中的单写入协程按 `receiptId` 幂等提交，因此不存在多个进程争抢 DuckDB 文件的问题。

核心表分为五组：

1. 原文：`episodes`, `scenes`, `blocks`, `packets`；
2. 观察：`mentions`, `local_subjects`, `semantic_spans`, `semantic_assertions`, `semantic_resolutions`, `appearances`, `facts`, `relations`, `change_events`, `exclusions`；
3. 比较：`pair_features_v4`, `pair_scores`, `hard_constraints`, `agent_judgements`；
4. 结果：`entity_memberships`, `form_memberships`, `production_assets`, `human_components`；
5. 运行：`jobs`, `receipts`, `stage_events`, `checkpoints`。

每次成功提交产生单调递增的 `commit_seq`。SQLite FTS5 只是 `blocks`、`mentions`、`facts` 的派生证据索引，保存同一个 `commit_seq`；索引落后时补写，损坏时从 DuckDB 重建，不参与真相判定。

## 8. 不再依赖候选 Top-K：兼容域内全量两两评分

旧方案最根本的问题是先决定“谁有资格被比较”，导致异名链召回失败。新架构先计算数量：

```text
pairs(domain) = n × (n - 1) / 2
```

对于 5000 条局部主体记录，全量只有约 1250 万对。实际按不可混淆的大域拆开后更少，DuckDB 与 RapidFuzz 批处理路径可以直接分块计算。身份兼容域只使用不会丢失变身或机械角色的粗边界：

- `actor`：人形角色、NPC、生物、具有身份连续性的机械主体；
- `object`：道具、设备、载具和可分离服装；
- `place`：场景空间；
- 显式变身/身份事实可以跨 `actor` 子类型连接。

每一对都写入 `pair_scores`，终态只能是：

```text
HARD_SAME
HARD_DIFFERENT
AUTO_SAME
AUTO_DIFFERENT
AMBIGUOUS
RELATED_ONLY
INCOMPATIBLE_DOMAIN
```

FTS5、RapidFuzz 和图算法只增加特征或取证，不再决定某一对有没有资格进入系统。V4 在线路径不因 Pair 预算启用 blocking、Top-K 或 ANN；规模超出验收预算时应失败关闭或停留在 Shadow，而不是减少 Pair 覆盖。

## 9. pair 特征

### 9.1 字符串与词频

- 完全相同的规范称呼；
- 去头衔、职业、亲属称呼后的名称关系；
- RapidFuzz `ratio`、`WRatio`、Jaro-Winkler、编辑距离；
- 称呼在全剧中的逆频率，避免“老师”“先生”等高频泛称造成过合并；
- 否认称呼不能作为 DIFFERENT 的充分条件，只作为上下文事实。

### 9.2 结构与剧情

- 同一场同时作为两个独立行动主体出现；
- 直接称呼、问答邻接、说话人和动作目标；
- 共同人物、共同地点、持有物和关系邻域；
- 角色固定行为锚点、身体标记、职业经历；
- 时间重叠冲突和连续换装/变身事件；
- 明示别名、身份揭示、亲属或上下级关系；
- 资产大域兼容性。

NetworkX 将上述事实物化为异构 `MultiDiGraph`。Jaccard、Adamic-Adar 等图分数只能作为解释或离线校准特征，不能单独产生 SAME。

## 10. Splink 的离线 Shadow 边界

Splink 不在 V4 在线路径中执行。在线 Pair 由 typed ledger、RapidFuzz `float64` 特征和 `local-rules-v3` 生成终态；硬约束与 CP-SAT 决定实体分区，在线报告中的 `splink_prediction_count` 必须为零。

后续离线实验可以读取同一 typed features 和人工 Gold，分别对 actor/place/object 输出 precision、recall、ROC、阈值敏感性和训练指纹。离线结果只能用于审计或提出规则调整，不能直接写入正式 Pair、替换硬约束、启用 blocking，或用 Splink clustering 生成在线实体。任何在线变更仍须重新通过 Gold 与性能门槛。

## 11. Agent 小范围判定

Agent 不再接收固定数量的查询，也不接收几百个独立案件。NetworkX 先把 `AMBIGUOUS` 边和相关硬约束组成组件；FTS5 为整个组件检索最小充分证据窗口。

回执只允许：

```text
SAME
DIFFERENT
RELATED
INSUFFICIENT
```

每个判断必须引用证据 ID。组件超过单次 SDK 预算时，按边覆盖清单分片，允许多个 Agent 调用，但最终由 CP-SAT 对完整组件一次求解；包大小不能改变候选覆盖范围。

## 12. CP-SAT 实体分区

每个歧义组件独立求解，不建立全剧单体模型。当前求解器输入包括 `local-rules-v3` 权重、Agent 判断和硬约束。

硬约束至少包括：

- 每个局部主体恰好属于一个实体；
- `HARD_SAME` 必须同组；
- `HARD_DIFFERENT` 必须异组；
- 同场独立互动主体不能同组；
- `place` 不能与 `actor/object` 同组；
- mention-only 主体允许参与身份实体，但不能单独触发制作资产。

目标函数最大化证据支持，不以“实体越少越好”为主要目标，防止强行过合并。求出最优解后，通过反向固定关键边再次求解检测近似等价解；只有确实存在多解的组件进入人工。

## 13. 视觉形态是身份后的独立本地分区

实体确定后，对该实体全部 `appearance` 做全量两两比较：

- 稳定视觉事实是否兼容；
- 是否存在明确换装、伪装、变身、展开、损毁重构事件；
- 旧参考图能否在不互相冲突的提示词下稳定复现；
- 时间相邻但仅表情、姿势、光照、轻微污损的状态应保持同形态；
- 服装体系、整体轮廓、解剖、主要结构、空间布局改变应分形态。

当前 V4 使用本地 Visual Form 规则和状态机输出 `form_memberships`，不调用 Splink 或视觉 Agent。制作资产主键是 `(entity_id, form_id)`，所以“沈砚”可以保持一个实体，同时拥有灰斗篷、工装、舞台杂工服、丧服等多个制作形态。

道具自身状态和角色穿戴形态可通过 `RELATED` 连接，但不能错误合并：银狐面具可以既是独立道具，又是沈砚丧服形态的一项视觉事实。

## 14. 制作资产判定

身份实体和视觉形态先完整保留，再执行制作判定：

```text
至少一个 appearance 的 presence_mode ∈ {direct, clear_media}
AND
至少一个 production_signal 证明需要独立稳定参考
```

`mentioned`、`voice_only`、名册或广播不满足视觉出现条件。一个 mention-only 别名如果后来与已出现实体合并，可以成为该实体别名；如果始终没有视觉 appearance，则不会单独生成资产。

五条制作路线根据“最终参考图解决什么问题”确定，而不是根据剧情身份或名称确定。分类无法唯一确定时才作为实体组件的一项附加人工问题，禁止跨 Sheet 重复登记。

## 15. 剧本事实、世界观和设计输入

每个生产资产编译出三层内容：

```json
{
  "scriptFacts": [],
  "visualFacts": [],
  "worldConstraints": [],
  "baseDesignInput": {},
  "formDesignInput": {}
}
```

- `scriptFacts` 是 Excel“剧本事实”的来源，保存与该资产有关的身份、关系、能力、经历和稳定约束；
- `visualFacts` 只保存剧本明示的外观、结构和空间事实；
- `worldConstraints` 只引用稳定世界规则；
- `baseDesignInput` 保存跨形态共享的人物/物种/机械/空间设计约束；
- `formDesignInput` 保存当前形态的完整体系和相对基础形态的变化。

角色设计 Agent 可以补足生成所需但原文未明确的视觉维度，所有补足项标记为 `DESIGN_PROPOSAL`，不得写回前三类事实或参与身份消解。

## 16. 并发和 40 分钟预算

并发仅用于重叠彼此独立的 Agent 等待时间，不作为架构收益的证明：

1. 场景包进入全局 work-stealing 队列，不按“整集一个会话”串行；
2. 每个 Agent 调用独立，任意集的包完成后立即提交；
3. 协调器每累计一批新记录就计算 `new × existing` 和 `new × new`，实体图持续演进；
4. 全部包完成后只执行一次短时间全量一致性校验，不囤积待 Agent 案件；
5. CPU 评分、图更新与下一批 Agent 调用重叠执行；
6. 角色设计在实体及形态稳定后按资产并发，但受 SDK 上限统一限流。

每次运行必须输出：

- 结构解析、观察提取、pair 计算、Agent 裁决、求解、视觉形态、设计、适配各阶段墙钟时间；
- Agent 累计工作秒数和调用次数；
- pair 总数、自动 SAME/DIFFERENT 数、歧义组件数；
- 人工组件数；
- SDK 重试、限流和最大输入/输出 token。

## 17. 失败关闭和回滚

以下任一条件不满足时不得发布：

- block coverage 不完整；
- 任一局部主体或 pair 没有终态；
- MUST/CANNOT 冲突未解决；
- 任一 appearance 未进入一个视觉形态；
- mention-only 被单独编译为制作资产；
- 五类制作路线发生重复；
- 人工歧义组件超过 10；
- 金标精度或运行预算未达到验收阈值。

每个阶段以 DuckDB checkpoint 和不可变运行 manifest 保存。回滚只切换新引擎 run 指针，不触碰旧正式资产数据。

## 18. 切换策略

1. 在独立目录实现 resolver、数据库 schema 和 observation contract；
2. 用八集盲测完成全链路，不调用旧跨集消解代码；
3. 达到精度、人工数和时间门槛后，生成只读兼容投影；
4. 将投影与现有注册资产表、Excel 测试对照；
5. 用户确认后才把新引擎设为默认；旧流程保留一个版本作为可回滚路径，随后再删除。
