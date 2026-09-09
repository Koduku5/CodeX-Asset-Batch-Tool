# 剧本资产拆分架构与数据流程

> 历史架构文档：本文中的分块累计归并及旧执行路径已被替换。当前执行、有效 MD、并发与数据去向以 [剧本资产分析当前执行说明](screenplay-analysis-runtime.md) 和 [ADR 0008](adr/0008-evidence-scoped-resolution.md) 为准。下文保留用于理解旧持久数据，不作为运行规则或新功能实施依据。

本文面向不了解具体宿主、代码仓库和部署环境的 AI，用于说明一份剧本如何经过确定性拆分、Agent 语义提取、跨集归并和人工审核，最终形成正式资产。

本文只描述三件事：

1. 系统由哪些组件实现；
2. 每个阶段的数据字段是什么；
3. 数据如何从剧本逐步变成正式资产。

## 1. 架构总览

整条流水线采用三方协作模型：

```text
确定性宿主程序
  +
结构化输出 Agent
  +
人工审核
```

各自职责：

| 参与者 | 负责内容 |
|---|---|
| 确定性宿主程序 | 文本规范化、集场拆分、证据定位、调度、校验、候选 ID、分组 ID、正式 ID、状态机、事务和正式发布 |
| Agent | 逐集识别视觉资产、判断跨集候选是否属于同一资产、生成世界观和制作说明 |
| 人工审核 | 处理身份、名称、类别、视觉形态和制作资格歧义 |

核心原则：

> Agent 负责开放语义，宿主负责事实约束，人工负责无法自动消除的歧义。

完整数据流：

```mermaid
flowchart TD
  A[原始剧本] --> B[规范化剧本文档]
  B --> C[冻结来源]
  C --> D[逐集快照]
  D --> E[每集五类 Agent 提取]
  E --> F[规范化 Candidate]
  F --> G[按六集建立 Merge Block]
  G --> H[对累计 Candidate 全集重新分区]
  H --> I[最终 Partition]
  I --> J[Review Draft]
  J --> K[人工处理冲突]
  K --> L[Identity Seal]
  L --> M[Approved Asset Queue]
  M --> N[逐资产制作说明]
  N --> O[Current Formal Assets]
```

## 2. 公共类型

### 2.1 资产类别

```ts
type Category =
  | "characters"
  | "extras"
  | "scenes"
  | "props"
  | "creatures";
```

类别顺序固定为：

```text
characters
→ extras
→ scenes
→ props
→ creatures
```

对应正式编号前缀：

| Category | 含义 | 编号前缀 |
|---|---|---|
| `characters` | 人物 | `CHAR` |
| `extras` | 群演 | `CROWD` |
| `scenes` | 场景 | `SCENE` |
| `props` | 道具 | `PROP` |
| `creatures` | 生物 | `CREATURE` |

### 2.2 原文位置

```ts
type SourceSpan = {
  startByte: number;
  endByte: number;
};
```

约束：

- 位置单位是 UTF-8 字节；
- `startByte >= 0`；
- `endByte > startByte`；
- 该范围必须能够从规范化剧本中截取出对应文本。

使用字节位置而不是字符下标，是为了避免中文、Emoji 和其他多字节字符导致位置漂移。

### 2.3 人工复核原因

```ts
type ReviewReason =
  | "identity"
  | "visual_form"
  | "category"
  | "name"
  | "production_qualification";
```

字段含义：

| ReviewReason | 含义 |
|---|---|
| `identity` | 多个候选是否真的是同一实体仍不确定 |
| `visual_form` | 同一身份是否应拆成不同视觉形态仍不确定 |
| `category` | 资产类别存在歧义 |
| `name` | 同组候选使用不同名称，需要确定正式名称 |
| `production_qualification` | 该对象是否值得进入正式生产仍不确定 |

## 3. 第一阶段：剧本规范化与结构识别

### 3.1 实现方式

这一阶段由确定性程序完成，不调用 Agent。

处理步骤：

```text
读取原始剧本
  ↓
提取正文
  ↓
统一换行和 Unicode
  ↓
识别集标题
  ↓
识别场景标题
  ↓
建立 UTF-8 字节位置
  ↓
计算来源指纹
```

### 3.2 来源清单

```ts
type SourceManifestItem = {
  name: string;
  size: number;
  sha256: string;
};
```

`sourceFingerprint` 是对整个来源清单计算的摘要，用来表示“本次分析基于哪一份剧本”。

### 3.3 剧本文档

```ts
type ScreenplayDocument = {
  protocolVersion: string;
  projectId: string;
  phase: "ready" | "frozen";
  sourceFilename: string;
  sourceManifest: SourceManifestItem[];
  sourceFingerprint: string;
  sourceFrozenAt: string | null;
  normalizedByteLength: number;
  normalizedText: string;
  episodes: EpisodeIndex[];
  createdAt: string;
  updatedAt: string;
};
```

### 3.4 集结构

```ts
type EpisodeIndex = {
  episodeIndex: number;
  originalLabel: string;
  labelSpan: SourceSpan;
  sourceSpan: SourceSpan;
  scenes: SceneIndex[];
};
```

### 3.5 场景结构

```ts
type SceneIndex = {
  sceneIndex: number;
  episodeIndex: number;
  originalLabel: string;
  labelSpan: SourceSpan;
  sourceSpan: SourceSpan;
};
```

字段说明：

- `episodeIndex` 按剧本中出现顺序从 1 开始；
- `sceneIndex` 在整部剧本中全局递增，不在每集重新计数；
- `originalLabel` 保留原始标题；
- `labelSpan` 指标题本身；
- `sourceSpan` 指整集或整场正文范围。

## 4. 第二阶段：冻结来源与逐集拆分

### 4.1 冻结来源

正式分析开始前，宿主重新读取剧本并重新计算来源身份。

如果来源没有变化：

```text
phase: ready → frozen
```

冻结后的意义：

- 后续所有 Candidate 都绑定同一份剧本；
- 每条证据都能稳定回溯原文；
- 已开始的运行不能静默替换剧本；
- 换稿应建立新的来源版本或新项目。

### 4.2 逐集快照

当前正式拆分层级只有：

```text
Episode
  └─ Scene
```

逐集快照结构：

```ts
type EpisodeSnapshot = {
  version: 1;
  kind: "screenplay-episode";
  sourceFingerprint: string;
  sourceManifest: SourceManifestItem[];
  episodeIndex: number;
  originalLabel: string;
  sourceSpan: SourceSpan;
  text: string;
  scenes: EpisodeScene[];
};

type EpisodeScene = {
  sceneIndex: number;
  originalLabel: string;
  sourceSpan: SourceSpan;
  text: string;
};
```

`text` 不是模型摘要，而是从冻结剧本对应字节范围截取的原文。

### 4.3 发布方式

全部逐集快照先完整生成并验证，然后作为一个整体发布。

这样能够避免：

- 只生成了前几集；
- 同一项目混入两个剧本版本；
- 读取到半写入数据；
- 重试时覆盖一部分已完成快照。

## 5. 第三阶段：逐集五类 Candidate 提取

### 5.1 为什么按五类分别调用 Agent

人物、群演、场景、道具和生物具有不同的识别标准。将每一集拆成五个结构化任务，可以：

- 降低单次上下文复杂度；
- 为每类使用不同判断规则；
- 独立重试失败类别；
- 独立统计各类候选；
- 保证每个结果只有一个确定类别。

同一集的五个任务可以并行执行。

### 5.2 Agent 原始输出

```ts
type RawCandidateResult = {
  episodeIndex: number;
  category: Category;
  sourceFingerprint: string;
  candidates: RawCandidate[];
};

type RawCandidate = {
  proposedName: string;
  scriptSetting: string;
  occurrenceFacts: RawOccurrenceFact[];
};

type RawOccurrenceFact = {
  sceneIndex: number;
  text: string;
};
```

Agent 只提交：

- 它认为存在什么资产；
- 建议叫什么；
- 当前集原文明确写出的稳定剧本设定是什么；
- 本集每次实际出场对应哪段场景原文。

Agent 不提交字节位置。字节位置由宿主根据证据原文重新计算。

### 5.3 规范化 Candidate

```ts
type CandidateOccurrenceFact = {
  sceneIndex: number;
  sourceSpan: SourceSpan;
  text: string;
};

type Candidate = {
  candidateId: string;
  episodeIndex: number;
  category: Category;
  proposedName: string;
  scriptSetting: string;
  sourceFingerprint: string;
  sourceOrder: number;
  occurrenceFacts: CandidateOccurrenceFact[];
};
```

字段说明：

| 字段 | 含义 |
|---|---|
| `candidateId` | 宿主生成的候选身份 |
| `episodeIndex` | 候选来自哪一集 |
| `category` | 候选属于哪一类 |
| `proposedName` | 当前集证据支持的建议名称 |
| `scriptSetting` | 逐字来自当前集原文的稳定外观、身份或视觉设定 |
| `sourceFingerprint` | 候选绑定的剧本版本 |
| `sourceOrder` | 本集、本类别中的稳定顺序 |
| `occurrenceFacts` | 已被宿主重新定位的逐次出场原文事实 |

候选 ID 形式：

```text
CAND-EP{四位集号}-{分类令牌}-{四位序号}
```

例如：

```text
CAND-EP0007-CHAR-0001
CAND-EP0007-PROP-0002
```

### 5.4 宿主规范化规则

Agent 返回后，宿主执行：

1. 校验外层字段和 Candidate 字段；
2. 检查 `episodeIndex`、`category` 和 `sourceFingerprint`；
3. 在指定场景中查找 `occurrenceFacts.text`；
4. 计算 `startByte/endByte`；
5. 合并名称和剧本设定完全相同的重复 Candidate；
6. 合并并去重它们的 Occurrence Facts；
7. 按证据位置稳定排序；
8. 生成 `candidateId` 和 `sourceOrder`。

同一 Candidate 的 Occurrence Facts 必须按原文位置严格递增。

### 5.5 单集 Candidate Receipt

一集的五个类别全部完成后，形成一份单集结果：

```ts
type EpisodeCandidateResult = {
  status: "succeeded";
  operationId: string;
  episodeIndex: number;
  sourceFingerprint: string;
  episode: EpisodeSnapshot;
  checkpoints: CandidateCheckpoint[];
  candidates: Candidate[];
};

type CandidateCheckpoint = {
  candidateCount: number;
  category: Category;
  inputFingerprint: string;
  operationId: string;
  schemaId: string;
  schemaSha256: string;
  sourceFingerprint: string;
  status: "succeeded";
};
```

每集必须有五个 Checkpoint，并按照固定类别顺序排列。

`Candidate` 仍不是正式资产。它表示：

> 在某一集、某一类别、基于一组原文证据观察到的一个资产身份主张。

不同集的多个 Candidate 可能最终属于同一个正式资产。

## 6. 第四阶段：跨集归并到底归并什么

### 6.1 归并对象

跨集归并的对象是 Candidate，不是剧集文本、场景摘要或正式资产。

它要回答：

> 截至当前处理范围，哪些 Candidate 实际上指向同一个潜在视觉资产？

例如：

```text
第 1 集：林岚
第 7 集：林医生
第 13 集：蒙面女人
```

如果证据表明三者是同一人物，三个 Candidate 可以进入同一个人物组；如果证据表明“蒙面女人”是替身，则应形成两个组。

### 6.2 固定六集分块

剧集按六集一块进行归并：

```text
Block 1 = 第 1–6 集
Block 2 = 第 7–12 集
Block 3 = 第 13–18 集
```

这个 Block 是调度单位，不是剧本文本中的语义 Block。

### 6.3 归并不是增量追加

当前设计采用“累计全集重新分区”，而不是“把新候选追加进旧组”。

处理 Block 1：

```text
输入候选 = 第 1–6 集全部成功 Candidate
输出 = 对第 1–6 集 Candidate 的完整分区
```

处理 Block 2：

```text
输入候选 = 第 1–6 集 Candidate + 第 7–12 集 Candidate
输入参考 = Block 1 的旧分组
输出 = 对第 1–12 集 Candidate 的完整新分区
```

处理 Block 3：

```text
输入候选 = 第 1–12 集 Candidate + 第 13–18 集 Candidate
输入参考 = Block 2 的旧分组
输出 = 对第 1–18 集 Candidate 的完整新分区
```

前序分组只是上一轮判断，Agent 可以：

- 保留旧组；
- 把新 Candidate 加入某个语义相同的组；
- 合并两个旧组；
- 拆开旧组；
- 推翻旧的身份判断；
- 重新选择参考 Candidate。

它不是对旧 `groupId` 执行 `append`、`mergeInto` 或增量 Patch。

### 6.4 Merge Binding

```ts
type CandidateReceiptHash = {
  episodeIndex: number;
  receiptHash: string;
};

type PartitionReference = {
  revisionId: string;
  partitionHash: string;
};

type RunFence = {
  runId: string;
  executionId: string;
  fenceEpoch: number;
};

type RuleBinding = {
  version: string;
  fingerprint: string;
};

type MergeBinding = {
  blockId: string;
  members: number[];
  candidateReceiptHashes: CandidateReceiptHash[];
  failedMembers: number[];
  predecessor: PartitionReference | null;
  runFence: RunFence;
  rules: RuleBinding;
  sourceFingerprint: string;
  inputFingerprint: string;
};
```

字段说明：

| 字段 | 含义 |
|---|---|
| `blockId` | 当前处理的六集块 |
| `members` | 当前块包含的集号 |
| `candidateReceiptHashes` | 当前块成功剧集的 Candidate Receipt 摘要 |
| `failedMembers` | 已经被明确确认失败的当前块成员 |
| `predecessor` | 前一分区版本 |
| `runFence` | 当前运行代次，防止过期任务提交 |
| `rules` | 本次归并规则版本 |
| `sourceFingerprint` | 剧本来源版本 |
| `inputFingerprint` | 上述绑定信息的规范摘要 |

### 6.5 发给 Merge Agent 的完整输入

```ts
type MergeAgentInput = MergeBinding & {
  episodeCandidateResults: EpisodeCandidateResult[];
  predecessorGroups: PartitionGroup[];
  outputSchema: object;
};
```

这里最重要的是：

- `episodeCandidateResults` 包含前序所有已成功剧集以及当前块成功剧集；
- 它不是只包含当前六集；
- `predecessorGroups` 是上一分区的完整分组，用于向 Agent 提供历史判断；
- Candidate 全集及其原始证据才是当前归并的事实输入；
- 前序 `groupId` 不是长期身份。

### 6.6 Merge Agent 输出

Agent 只返回分组操作：

```ts
type MergeAgentOutput = {
  operations: GroupOperation[];
};

type GroupOperation = {
  type: "group";
  category: Category;
  candidateIds: string[];
  referenceCandidateId: string;
  reviewReasons: ReviewReason[];
  inputFingerprint: string;
  rulesFingerprint: string;
};
```

每一条 `group` 表示一个潜在正式资产。

例如：

```json
{
  "type": "group",
  "category": "characters",
  "candidateIds": [
    "CAND-EP0001-CHAR-0001",
    "CAND-EP0007-CHAR-0001",
    "CAND-EP0013-CHAR-0001"
  ],
  "referenceCandidateId": "CAND-EP0001-CHAR-0001",
  "reviewReasons": [
    "identity",
    "visual_form",
    "name"
  ],
  "inputFingerprint": "当前累计输入的指纹",
  "rulesFingerprint": "当前归并规则的指纹"
}
```

这表示：

- 三个 Candidate 暂时被判断为同一个人物资产；
- 第 1 集 Candidate 被选为参考；
- 身份、外观形态和名称仍需人工确认。

### 6.7 Agent 不输出什么

Merge Agent 不输出：

- `groupId`；
- `assetId`；
- 正式资产名称；
- 聚合后的外观字符串；
- `mergeIntoPreviousGroupId`；
- 对旧分区的增量 Patch。

它只做三件事：

1. 把累计 Candidate 全集划分成组；
2. 为每个组指定一个参考 Candidate；
3. 标出需要人工复核的冲突。

### 6.8 宿主 Reducer 的硬约束

宿主对 Agent 输出执行完整分区校验：

1. 每个 Candidate 必须出现；
2. 每个 Candidate 只能出现一次；
3. 不得引用未知 Candidate；
4. 不得跨 Category 分组；
5. `referenceCandidateId` 必须在本组；
6. 参考 Candidate 必须与组 Category 相同；
7. `inputFingerprint` 必须匹配本次输入；
8. `rulesFingerprint` 必须匹配本次规则；
9. `reviewReasons` 只能使用允许枚举；
10. 输出排序必须能够被宿主规范化。

用集合表示：

```text
所有 Group 的 Candidate 集合两两不相交

并且

所有 Group 的 Candidate 并集
= 截至当前 Block 的全部成功 Candidate
```

这就是 Candidate Exactly-Once 守恒。

### 6.9 Partition Group

Reducer 通过后，宿主生成：

```ts
type PartitionGroup = {
  groupId: string;
  category: Category;
  candidateIds: string[];
  referenceCandidateId: string;
  reviewReasons: ReviewReason[];
};
```

`groupId` 形式：

```text
{当前 blockId}-{分类令牌}-{四位组序号}
```

例如：

```text
block-003-CHAR-0001
```

`groupId` 只在当前分区版本中有效。下一块重新分区后，即使还是同一角色，也可能生成新的 `groupId`。

正式长期 ID 只会在人工审核封存时生成。

### 6.10 Partition Revision

```ts
type PartitionRevision = {
  protocolVersion: number;
  revisionId: string;
  operationId: string;
  operationHash: string;
  checkpointType: "merge" | "noop";
  inputFingerprint: string;
  blockId: string;
  members: number[];
  candidateReceiptHashes: CandidateReceiptHash[];
  failedMembers: number[];
  predecessor: PartitionReference | null;
  runFence: RunFence;
  rules: RuleBinding;
  sourceFingerprint: string;
  groups: PartitionGroup[];
  partitionHash: string;
};
```

每个 Partition Revision 都是截至当前 Block 的完整分区快照，不是增量差异。

`predecessor` 把多个快照连接成单线性历史：

```text
Partition Block 1
  → Partition Block 2
  → Partition Block 3
  → Final Partition
```

如果当前块所有剧集都被人工确认失败，则不调用 Merge Agent，而是生成 `noop` Revision，直接继承前序 Groups，使分区链仍能明确向前推进。

## 7. 跨块归并完整示例

假设每六集一个 Block，并在第 1、7、13 集分别观察到同一人物的不同称呼和外观。

### 7.1 第 1 集 Candidate

```json
{
  "candidateId": "CAND-EP0001-CHAR-0001",
  "episodeIndex": 1,
  "category": "characters",
  "proposedName": "林岚",
  "scriptSetting": "大学时期的林岚留着短发、穿着校服",
  "sourceFingerprint": "SOURCE-A",
  "sourceOrder": 1,
  "occurrenceFacts": [
    {
      "sceneIndex": 3,
      "sourceSpan": {
        "startByte": 420,
        "endByte": 468
      },
      "text": "大学时期的林岚留着短发、穿着校服，抱着书从教学楼跑出来。"
    }
  ]
}
```

Block 1 处理后形成：

```text
Group A = {第1集“林岚”}
```

### 7.2 第 7 集 Candidate

```json
{
  "candidateId": "CAND-EP0007-CHAR-0001",
  "episodeIndex": 7,
  "category": "characters",
  "proposedName": "林医生",
  "scriptSetting": "十年后的林岚留着长发，穿白大褂，戴银框眼镜",
  "sourceFingerprint": "SOURCE-A",
  "sourceOrder": 1,
  "occurrenceFacts": [
    {
      "sceneIndex": 28,
      "sourceSpan": {
        "startByte": 15100,
        "endByte": 15166
      },
      "text": "十年后的林岚留着长发，穿白大褂，戴银框眼镜；旧同学叫她林医生。"
    }
  ]
}
```

Block 2 归并时，输入不是只有第 7 集，而是：

```text
累计 Candidate = {
  第1集“林岚”,
  第7集“林医生”
}
```

Agent 可以输出：

```text
Group A = {
  第1集“林岚”,
  第7集“林医生”
}

reviewReasons = [name, visual_form]
```

它的含义是：身份证据足以暂时合并，但名称和外观差异需要审核。

### 7.3 第 13 集 Candidate

```json
{
  "candidateId": "CAND-EP0013-CHAR-0001",
  "episodeIndex": 13,
  "category": "characters",
  "proposedName": "蒙面女人",
  "scriptSetting": "蒙面女人穿黑色风衣、佩戴面罩",
  "sourceFingerprint": "SOURCE-A",
  "sourceOrder": 1,
  "occurrenceFacts": [
    {
      "sceneIndex": 52,
      "sourceSpan": {
        "startByte": 23300,
        "endByte": 23378
      },
      "text": "蒙面女人穿黑色风衣、佩戴面罩；她摘下面罩时，周衡喊道：林岚。"
    }
  ]
}
```

Block 3 归并时，输入全集是：

```text
{
  第1集“林岚”,
  第7集“林医生”,
  第13集“蒙面女人”
}
```

如果 Agent 判断三者是同一人：

```text
Group A = {第1集, 第7集, 第13集}
reviewReasons = [identity, visual_form, name]
```

如果后续证据表明蒙面女人是替身，Agent 可以推翻前序假设：

```text
Group A = {第1集“林岚”, 第7集“林医生”}
Group B = {第13集“蒙面女人”}
```

这说明前序 Group 不是永久身份；每个 Block 都对累计 Candidate 全集重新形成完整 Partition。

## 8. 第五阶段：Review Draft

### 8.1 从 Partition 生成审核资产

最终 Partition 的每个 Group 转换为一个 Review Draft Asset：

```ts
type ReviewDraftAsset = {
  draftAssetId: string;
  category: Category;
  assetName: string;
  scriptSetting: string;
  candidateIds: string[];
};
```

初始字段来源：

| 字段 | 生成方式 |
|---|---|
| `draftAssetId` | 基于当前 `groupId` 生成 |
| `category` | 继承 Group Category |
| `assetName` | 取 Reference Candidate 的 `proposedName` |
| `scriptSetting` | 合并组内所有非空且不重复的原文剧本设定 |
| `candidateIds` | 继承 Group 的完整 Candidate 集合 |

多个外观描述以空行拼接：

```text
大学时期，短发，穿校服。

十年后，长发，白大褂，银框眼镜。

雨夜行动形态，黑色风衣，佩戴面罩。
```

不同视觉形态的原文设定先保留在一个字符串中，并通过 `visual_form` 提醒人工决定是否拆成多个正式资产。逐次动作、走位和临时状态不进入该字符串，它们保留在 Candidate 的 `occurrenceFacts` 中。

### 8.2 Review Case

```ts
type ReviewCase = {
  caseId: string;
  category: Category;
  candidateIds: string[];
  conflictTypes: ReviewReason[];
  candidates: Candidate[];
};
```

除了 Merge Agent 主动给出的 `reviewReasons`，宿主还会自动补充：

- 同组 `proposedName` 不止一个时，加入 `name`；
- 同组非空 `scriptSetting` 不止一个时，加入 `visual_form`。

### 8.3 Review Revision

```ts
type ReviewReference = {
  revisionId: string;
  draftHash: string;
};

type ReviewDraftRevision = {
  version: 1;
  kind: "screenplay-identity-review-draft";
  revisionId: string;
  sourcePartition: PartitionReference;
  parentReference: ReviewReference | null;
  operationId: string;
  operationHash: string;
  assets: ReviewDraftAsset[];
  deletedCandidateIds: string[];
  resolvedConflictIds: string[];
  draftHash: string;
};
```

审核操作：

| 操作 | 作用 |
|---|---|
| `rename` | 修改一个 Draft Asset 的名称 |
| `change_category` | 修改类别 |
| `merge` | 将多个同类别 Draft Asset 合为一个 |
| `split` | 把一个 Draft Asset 的 Candidate 完整重分配为多个资产 |
| `delete` | 将该资产的 Candidate 放入删除集合 |
| `confirm` | 确认相关冲突已经人工处理 |
| `undo` | 生成新 Revision，恢复父 Revision 内容 |

### 8.4 审核守恒

任何审核操作后都必须满足：

```text
所有 assets[].candidateIds
+ deletedCandidateIds
= Final Partition 中的全部 Candidate
```

并且：

- 没有 Candidate 重复；
- 没有 Candidate 遗漏；
- 没有未知 Candidate；
- Split 必须完整重分配原资产的 Candidate；
- 不同 Category 的资产不能直接 Merge。

## 9. 第六阶段：Identity Seal 与正式身份队列

### 9.1 Seal 前提

只有满足以下条件才能封存：

1. Review Revision 是当前有效版本；
2. Review 绑定最终 Partition；
3. Candidate Ownership 完整守恒；
4. 所有 Review Case 已解决；
5. 每个保留资产至少包含一个 Candidate；
6. 正式名称和 Category 有效。

### 9.2 Seal Asset 字段

```ts
type IdentitySealAsset = {
  draftAssetId: string;
  category: Category;
  assetName: string;
  scriptSetting: string;
  candidateIds: string[];
  appearanceCount: number;
  sourceOrder: number;
  assetId: string;
};

type SealedOccurrenceFact = {
  assetId: string;
  episodeIndex: number;
  sceneIndex: number;
  text: string;
};
```

字段说明：

| 字段 | 含义 |
|---|---|
| `draftAssetId` | 来源审核资产身份 |
| `category` | 最终类别 |
| `assetName` | 最终名称 |
| `scriptSetting` | 审核后的原文剧本设定 |
| `candidateIds` | 该正式身份包含的全部来源 Candidate |
| `appearanceCount` | Candidate 覆盖的不同剧集数量 |
| `sourceOrder` | 正式队列中的全局顺序，从 1 连续递增 |
| `assetId` | 宿主在 Seal 时生成的正式 ID |

### 9.3 `appearanceCount` 的准确含义

当前字段名容易被误解。

它的真实计算方式是：

```text
该资产 candidateIds 覆盖的不同 episodeIndex 数量
```

因此：

- 同一人物在 3 集出现，即使外观完全相同，`appearanceCount = 3`；
- 同一人物在同一集有多个 Candidate，仍只计 1 集；
- 它更接近“有证据的分集出现次数”，不是结构化造型数量。

### 9.4 正式 ID

正式 ID 按 Category 独立计数：

```text
CHAR-001-EP1
CHAR-002-EP4
CROWD-001-EP2
SCENE-001-EP1
PROP-001-EP3
CREATURE-001-EP6
```

`-EPn` 使用从 1 开始的首次出场集序号，因此第一集首次出场就是 `-EP1`。正式 ID 只由宿主在 Seal 边界生成。Agent、Merge Group 和 Review Draft 都不能提前决定它。

### 9.5 Seal Revision

```ts
type IdentitySealReference = {
  sealId: string;
  sealHash: string;
};

type IdentitySealRevision = {
  version: 2;
  kind: "screenplay-formal-identity-seal";
  sealId: string;
  operationId: string;
  planHash: string;
  sourceDraft: ReviewReference;
  sourcePartition: PartitionReference;
  assets: IdentitySealAsset[];
  occurrenceFacts: SealedOccurrenceFact[];
  sealHash: string;
};
```

Seal 表示：

> 将仍可改名、合并、拆分和删除的审核草稿，转换成带稳定正式 ID 的不可变身份清单。

这份 Identity Seal 对外表现为 Approved Asset Queue。

它不是传统 FIFO 队列，没有逐项 `queued/running/failed` 状态。

## 10. 第七阶段：制作说明与 Current Formal Assets

### 10.1 制作说明工作单元

系统为 Seal 中的每个资产建立一个独立任务。

Agent 输入：

```ts
type ProductionNoteInput = {
  assetId: string;
  category: Category;
  assetName: string;
  scriptSetting: string;
  genre: string;
  worldOverview: string;
};
```

Agent 输出：

```ts
type ProductionNoteOutput = {
  productionNotes: string;
};
```

每项结果先写入可恢复草稿。只有全部资产都有非空 `productionNotes`，宿主才发布 Current Formal Assets。

### 10.2 Formal Asset

```ts
type FormalAsset = {
  assetId: string;
  category: Category;
  assetName: string;
  scriptSetting: string;
  appearanceCount: number;
  sourceOrder: number;
  productionNotes: string;
};
```

正式资产文档：

```ts
type FormalAssetsCurrent = {
  version: 2;
  kind: "formal-assets-current";
  assets: FormalAsset[];
};
```

`正式资产.json` 的顶层严格只有 `version`、`kind`、`assets`。它只负责当前可交付资产，不混入逐次出场明细。

Identity Seal 提交时，宿主在同一事务中另行投影专用查询文件 `出场事实.json`：

```ts
type OccurrenceFactsCatalog = {
  version: 1;
  kind: "screenplay-occurrence-facts";
  sourceSeal: {
    sealId: string;
    sealHash: string;
  };
  facts: Array<{
    assetId: string;
    assetName: string;
    category: AssetCategory;
    episodeIndex: number;
    sceneIndex: number;
    text: string;
  }>;
};
```

`出场事实.json` 用 `sourceSeal` 明确绑定生成它的正式身份封存，供用户按资产、集和场查询；它不进入 `正式资产.json`，也不输出为最终 Excel 工作表。最终 Excel 的角色、生物、群演、场景、道具表只包含 `资产ID`、`资产名称`、`制作说明`、`剧本设定` 四列。

从 Identity Seal 到 Formal Asset 时：

保留：

- `assetId`
- `category`
- `assetName`
- `scriptSetting`
- `appearanceCount`
- `sourceOrder`

移除：

- `draftAssetId`
- `candidateIds`

新增：

- `productionNotes`

Candidate 的出场事实不会在正式发布时丢失；它们在审核封存时补上最终 `assetId`，既保存在 Identity Seal 的顶层 `occurrenceFacts` 集合，也投影到独立的 `出场事实.json`。Formal Asset 主记录保持一项资产一行，不因主角反复出现而膨胀。

## 11. 三种“正式”对象的区别

### 11.1 Final Partition

```text
内容：Candidate 的完整跨集分组
身份：临时 Group ID
用途：进入人工审核
```

### 11.2 Approved Asset Queue

```text
内容：审核后的正式身份、名称、类别、外观、Candidate 来源
身份：正式 Asset ID
用途：生成世界观和制作说明
```

### 11.3 Current Formal Assets

```text
内容：正式身份字段 + 非空制作说明
身份：沿用正式 Asset ID
用途：制表、提示词编译和出图
```

三者关系：

```text
Final Partition
  + 人工审核
  + 正式 ID 分配
  = Approved Asset Queue

Approved Asset Queue
  + 每资产制作说明
  = Current Formal Assets
```

## 12. 状态与恢复架构

### 12.1 为什么每次 Agent 调用都要有唯一身份

Agent 调用可能遇到：

- 进程退出；
- 通信中断；
- 返回已经产生，但调用方没有收到；
- 用户暂停或取消；
- 宿主重启。

所以每次调用都保存唯一执行身份。

如果终态未知：

```text
先查询原调用
  ↓
确认成功 → 接纳原结果
确认失败 → 创建新尝试
仍然未知 → 保持阻塞
```

不能把超时直接当成失败并盲目重发。

### 12.2 Run Fence

`runId + executionId + fenceEpoch` 共同定义当前运行代次。

暂停后继续会创建新执行代次。旧代次迟到的 Agent 结果不能提交到新代次。

### 12.3 不可变 Revision

以下对象采用不可变版本：

- Partition；
- Review Draft；
- Identity Seal。

修改时生成新 Revision，而不是原地覆盖。

### 12.4 Current Pointer

系统用一个 Current Pointer 指向当前生效 Revision。

读取者先读 Pointer，再读取对应不可变 Revision，并验证摘要。

### 12.5 事务发布

发布顺序通常是：

```text
写临时结果
  ↓
写提交意图
  ↓
安装不可变 Revision
  ↓
比较当前前序版本
  ↓
切换 Current Pointer
  ↓
清理临时状态
```

崩溃恢复根据提交意图继续原事务，而不是重新生成一份可能不同的结果。

## 13. 端到端时序

```text
1. 宿主读取并规范化剧本。
2. 宿主识别集和场景，建立字节位置。
3. 宿主计算来源指纹。
4. 正式开始时再次核对来源并冻结。
5. 宿主按集生成 EpisodeSnapshot。
6. 每集拆成五个 Category Agent 任务。
7. Agent 返回名称、外观和证据原文。
8. 宿主验证证据并生成 Candidate。
9. 每集五类完成后发布 EpisodeCandidateResult。
10. 每六集形成一个 Merge Block。
11. 当前 Block 收集前序全部 Candidate 和当前块 Candidate。
12. Merge Agent 对累计 Candidate 全集输出完整 Group Partition。
13. 宿主 Reducer 验证 Candidate Exactly-Once。
14. 宿主生成 PartitionGroup 和 PartitionRevision。
15. 后续 Block 基于前序 Revision 对更大的累计全集重新分区。
16. 最终 Partition 转成 Review Draft。
17. 人工处理名称、身份、类别、视觉形态和制作资格冲突。
18. 宿主持续验证 Candidate Ownership 守恒。
19. 所有冲突清零后，宿主分配正式 Asset ID。
20. 宿主发布 Identity Seal，即 Approved Asset Queue。
21. Agent 生成统一世界观。
22. 系统为每个 Seal Asset 建立制作说明任务。
23. Agent 返回逐资产 Production Notes。
24. 所有制作说明完成后，宿主发布 Current Formal Assets。
25. 下游制表和出图流程只消费 Current Formal Assets。
```

## 14. 必须保持的不变量

1. 所有下游数据绑定唯一 `sourceFingerprint`。
2. 剧本切分由确定性程序完成。
3. Agent 原始输出不能直接成为正式数据。
4. 每条 Occurrence Fact 必须能回溯到冻结剧本原文。
5. 每个 Candidate 在一个 Partition 中必须恰好出现一次。
6. Candidate 不能跨 Category 自动归并。
7. 每个 Block 输出的是累计 Candidate 全集的完整 Partition。
8. 前序 Group 是参考假设，不是永久身份。
9. `groupId` 是版本局部 ID，不是正式资产 ID。
10. 不确定项进入 Review，而不是由宿主静默猜测。
11. Review 中所有 Candidate 必须保留唯一归属或明确删除。
12. 正式 `assetId` 只在 Identity Seal 时分配。
13. Approved Asset Queue 不包含 `productionNotes`。
14. 所有 Production Notes 完成后才发布 Current Formal Assets。
15. 未知 Agent 结果先对账，再决定是否重试。
16. Revision、摘要、前序引用和 Current Pointer 共同定义当前正式状态。

## 15. 一句话理解

系统先用确定性程序把剧本固定成可追溯的逐集原文，再让 Agent 从每集提取带证据的五类 Candidate；每处理一个六集块，Agent 都对截至当前块的累计 Candidate 全集重新做一次完整、互斥、无遗漏的资产分区，宿主验证守恒后交给人工解决身份与视觉形态歧义，最后由宿主分配正式 ID 并封存；全部资产补齐制作说明后，才形成可供制表和出图消费的 Current Formal Assets。
