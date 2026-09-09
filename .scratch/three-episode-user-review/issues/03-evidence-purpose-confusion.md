# 普通出场动作重复填入身份与视觉关键证据

Status: needs-triage
Blocked by: 用户完成本轮反馈并要求统一修改

## 用户反馈

用户指出“林通”的身份依据、身份／视觉关键证据、出场事实三栏完全相同，认为提取存在问题。本轮继续先记录，稍后一起改。

- 候选：`CAND-EP0002-CHAR-0004`，角色“林通”。
- `scriptSetting` 为空。
- 三栏共同原文：`△就在这时，手机传来震动，林通拿起手机一看，居然出现了新消息。`
- 第 2 集，第 8 场，原文字节 `[8287, 8380)`。

## 已核对证据

直接读取 clean-050 目标项目 `cache/screenplay/身份消解/候选/第0002集.json`，确认 `entity.evidence`、`keyEvidence`、`occurrenceFacts` 三个数组逐字相同。重复已经存在于原始候选 JSON。

这句话描述人物拿手机查看消息的当次出场动作，没有提供别名揭晓、身份关系、视觉设定或造型变化。将其同时标为身份及视觉关键证据，混淆了证据用途。

上游已发现明确约束冲突：

- `engine/assets/剧本资产分析/候选提取/characters.md` 要求 evidence 只保留身份、别名揭晓、视觉设定、变化和反例所需关键证据；出场动作另存 occurrenceFacts。
- `src/server/screenplay-pipeline/episode-candidate-schema.mjs` 中，v8 的实体 evidence 强制 `minItems: 1`；视觉 evidence 从同样强制至少一条的 occurrenceFacts schema 克隆，也要求非空。
- 因此，原文只有出场动作、没有额外身份或视觉依据的候选，无法按该 schema 如实输出空的关键证据数组。这是需要修正的结构约束冲突，不能仅修改 MD 文案。
- `episode-category-turn.mjs` 的 v8 路径分别映射实体 evidence、视觉 evidence 和 occurrenceFacts；本次不能只在快照展示里去掉重复就当作提取已修好。

## 后续工作内容与验收

统一修改时对齐可编辑 MD、当前输出 schema、持久结果校验、归并材料与查看页面的字段语义。没有相应关键依据时允许真实表达缺失；普通出场事实不为满足非空约束而塞入身份或视觉证据。林通这句话应作为出场依据保留，空剧本设定不应被补写。每类证据按原文实际支持的结论归类，页面避免无意义重复；不能通过删除必要原文来隐藏问题。

当前仅记录和只读核对，没有修改规则、schema、代码或运行中的项目。

## Comments

用户后续明确提醒“造型描述”本身混入非视觉内容。该问题单独记为 [08-visual-description-scope.md](08-visual-description-scope.md)，与本问题的三类证据用途混淆关联但不互相替代。本问题中的林通 scriptSetting 原本为空，不能声称林通这个样例已经证明造型描述字段也混入同一句动作。
