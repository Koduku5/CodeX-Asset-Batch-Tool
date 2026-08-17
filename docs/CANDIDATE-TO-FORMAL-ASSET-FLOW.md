# 单集候选到正式资产：Agent、Skill 与脚本分工

本文从“单集 JSON 已经完成候选提取”开始，直接说明候选如何变成正式资产，以及每一步由哪个 Agent、Skill 或固定脚本负责。

## 一眼看清谁负责什么

| 顺序 | 执行者 | 实际文件 | 输入 | 输出 | 能否直接生成正式资产 |
|---|---|---|---|---|---|
| 1 | 固定脚本 | `engine/scripts/pipeline/write_episode_candidates.py` | 单集候选回执 | 候选检查点 | 否 |
| 2 | 固定脚本 | `engine/scripts/pipeline/prepare_semantic_bridge.py` | 全部单集候选 | 跨集候选组件包 | 否 |
| 3 | Agent + Skill | `ka-cross-episode-identity-recall/SKILL.md` | 跨集候选组件包 | `bridgeGroups`、`aliasClaims` | 否 |
| 4 | 固定脚本 | `engine/scripts/pipeline/write_semantic_bridge_decision.py` | 第 3 步 Agent 回执 | 已校验的跨集线索回执 | 否 |
| 5 | 固定脚本 | `engine/scripts/pipeline/prepare_asset_coreference.py` | 候选、精确名称连接、跨集线索回执 | `CASE-...` 身份案件 | 否 |
| 6 | Agent + Skill | `ka-asset-identity-visual-resolution/SKILL.md` | 一个完整身份案件 | `entities`、`visualForms`、`uncertainIdentityCandidates` | 否 |
| 7 | 固定脚本 | `engine/scripts/pipeline/write_coreference_decision.py` | 第 6 步 Agent 回执 | 已校验的第一轮案件回执 | 否 |
| 8 | 固定脚本 | `engine/scripts/pipeline/prepare_residual_cases.py` | 第一轮全部回执 | 必要时生成 `RCASE-...` 受影响案件 | 否 |
| 9 | Agent +同一 Skill | `ka-asset-identity-visual-resolution/SKILL.md` | 一个完整 `RCASE-...` | 重新完成两层分组 | 否 |
| 10 | 固定脚本 | `engine/scripts/pipeline/finalize_asset_coreference.py` | 所有已校验回执 | 正式 `entityId`、`assetId`、累计资产、逐集正式投影和证据账本 | 是 |

JavaScript 编排入口是 `src/server/codex-agent/screenplay-analysis-action.mjs`。它负责按顺序调用上述脚本和 Agent、控制并发、读取检查点；它不替 Agent 做身份或视觉判断。

## 第一步 Agent：跨集找身份线索

Agent 必须读取 `skills/.agents/skills/ka-cross-episode-identity-recall/SKILL.md`、本包实际类别对应的一个或多个 `references/*.md`，以及每次必读的 `references/alias-claims.md`。调用提示词只携带 Skill 名称和本次 JSON；不同类别的规则可分别修改。

关键输入字段：

- `bridgeId`：本次组件包编号。
- `components[]`：固定脚本已经按精确名称或别名连接好的候选组件。
- `componentId`：组件编号。
- `candidates[]`：组件里的单集候选。
- `candidateId`：一个具体候选的编号。
- `identityEvidence[]`：候选的原文身份证据。
- `identityFacts[]`：跨集身份事实。

关键输出字段：

- `bridgeGroups[].componentIds`：哪些组件应当一起进入后续身份案件。它只表示“需要共同复核”，不表示“已经确认是同一个人或物”。
- `aliasClaims[].targetCandidateId`：别名具体属于哪个候选。
- `aliasClaims[].alias`：有原文证据的称呼。
- `aliasClaims[].claimType`：`attested` 表示原文直接出现；`derived` 表示可以从原文明示规则确定性推出。
- `aliasClaims[].evidenceRefs`：直接支持别名声明的证据编号。

固定脚本随后校验组件编号、候选编号和证据编号，Agent 不能绕过这些字段限制。

## 第二步 Agent：判断主体并分视觉形态

Agent 必须读取 `skills/.agents/skills/ka-asset-identity-visual-resolution/SKILL.md` 和案件 `category` 对应的一个 `references/*.md`。它对一个完整案件做两层判断：

1. `entities[]`：哪些候选属于同一个现实主体或同一件具体物件。
2. `entities[].visualForms[]`：同一实体内，哪些候选可以复用同一张视觉资产。

关键输入字段：

- `caseId`：案件编号。
- `candidates[]`：本案必须完整处理的候选全集。
- `nameClaims[]` / `aliasClaims[]`：称呼指向证据，只辅助身份判断。
- `scriptSetting`：原文里的画面状态。
- `visualEvidenceMode`：`explicit` 表示有明确视觉信息；`unspecified` 表示本集没有提供可比较信息，不代表新形态。
- `evidence[].blockId`：Agent 输出证据引用时允许使用的编号。

关键输出字段：

- `entities[].candidateIds`：同一实体中的候选。
- `entities[].canonicalCandidateId`：该实体信息最完整的规范候选。
- `entities[].supportingEvidenceIds`：直接支持身份分组的证据。
- `visualForms[].candidateIds`：可以复用同一张视觉资产的候选。
- `visualForms[].canonicalCandidateId`：该视觉组中视觉证据最完整的规范候选。
- `visualForms[].supportingEvidenceIds`：直接支持视觉分组的证据。
- `uncertainIdentityCandidates[]`：主体身份本身仍无法归属的候选；不能拿它代替“视觉信息不足”。

Agent 不输出 `entityId`、`assetId` 或正式资产名称。固定脚本会验证每个 `candidateId` 恰好出现一次、每个视觉组完整覆盖所属实体，并检查证据引用。

## 最后怎样成为正式资产

`finalize_asset_coreference.py` 在所有案件回执到齐后统一执行：

1. 读取第一轮和必要的第二轮回执。
2. 检查实体分组、视觉分组、候选覆盖和证据引用的一致性。
3. 从 `canonicalCandidateId` 对应候选的 `proposedName` 派生规范名称。
4. 为实体分配 `entityId`，为每个视觉形态分配 `assetId`。
5. 将候选级别名声明映射到对应实体或待确认记录。
6. 原子写入累计资产、逐集正式分析、待确认记录、角色出场账本和别名称呼账本。

因此，语义规则改动只需要编辑两个 Skill 目录中的 `SKILL.md` 或对应类别 reference；数据准备、编号分配、结构校验和文件写入仍留在固定脚本里。
