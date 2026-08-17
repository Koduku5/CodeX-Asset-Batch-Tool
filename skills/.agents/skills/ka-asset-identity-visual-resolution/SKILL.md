---
name: ka-asset-identity-visual-resolution
description: 分析身份案件，依据原文证据完成同一主体判断和同一视觉资产复用分组。用于输入包含 caseId、category、candidates、evidence、visualEvidenceMode 的身份与视觉形态两层裁决任务。
---

# 主体身份与视觉形态分组

本任务只裁决输入候选的主体身份和视觉形态分组。输出只引用现有 `candidateId`，不创建正式 `entityId` 或 `assetId`。

## 执行顺序

先依据 `category` 完整读取且只读取一个对应 reference，再完成两层分组：

- `characters` 或 `extras`：[角色、NPC 与群演](references/characters-extras.md)
- `creatures`：[生物](references/creatures.md)
- `scenes`：[场景](references/scenes.md)
- `props`：[道具](references/props.md)

第一层用 `entities[]` 判断哪些候选属于同一个现实主体、同一具体物件或同一具体空间；第二层在每个实体内部用 `visualForms[]` 判断哪些候选可以复用同一张视觉资产。当前类别的身份边界和正面视觉差异标准只由当前 reference 定义。

## 输入字段

- `caseId`：本案固定编号，原样返回。
- `candidates[]`：需要裁决的候选全集；输出只能引用其中的 `candidateId`。
- `proposedName`、`nameClaims[]`、`aliasClaims[]`：只用于身份判断和供脚本选择正式名称，不能单独证明视觉变化。
- `evidence[]`：候选的原文证据；`supportingEvidenceIds` 只能引用其中真实 `blockId`。
- `scriptSetting`：原文可见状态，按当前类别 reference 判断是否属于视觉差异。
- `visualEvidenceMode: "explicit"`：存在当前类别可比较的原文明示视觉信息。
- `visualEvidenceMode: "unspecified"`：本集没有可比较视觉信息；不表示出现了新形态。

## 共通分组规则

- 每个输入 `candidateId` 在身份层必须恰好出现一次：属于一个 `entity`，或属于 `uncertainIdentityCandidates`。
- 只有主体身份仍无法归属时才使用 `uncertainIdentityCandidates`；视觉证据不足不能改写成身份不确定。
- 每个 `entity` 的 `visualForms` 必须完整且不重不漏地分区该实体全部候选。
- 只有当前类别 reference 定义的明确、正面视觉差异证据才能新增视觉形态。没有明确差异或无法确认时复用已有形态，不得为了保险拆分。
- `unspecified` 不能单独建立新形态；实体全部为 `unspecified` 时只能输出一个基准形态。
- 实体中只要存在 `explicit` 候选，每个视觉形态都必须至少含一个 `explicit` 候选；视觉形态的 `canonicalCandidateId` 选择组内视觉证据最完整的 explicit 候选。
- 实体的 `canonicalCandidateId` 选择身份信息最完整的候选。每层 `supportingEvidenceIds` 只引用直接支持该层结论的证据。
- `entities[]`、每个 `visualForms[]` 和 `uncertainIdentityCandidates[]` 的 `supportingEvidenceIds` 都必须至少包含一项，绝不能返回空数组；只允许引用该层候选范围内真实存在的 `evidence[].blockId`。
- 当一个基准视觉形态全部由 `unspecified` 候选组成时，也要引用至少一项成员的出场、称呼或身份原文作为该基准分组的追溯证据；缺少明确外观信息不等于允许空证据。

## 第二轮案件

`schemaVersion: 6` 且 `round: 1` 表示唯一残余轮案件。`residualTarget` 只是查找线索，不是合并结论。必须重新检查本案全部候选并完整重做两层分组，不能只判断新增目标。

严格按本次调用提供的 output schema 返回 JSON，不增加字段或解释文字，不改写任何输入编号。
