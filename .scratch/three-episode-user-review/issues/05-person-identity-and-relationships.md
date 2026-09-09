# 人物身份和关系缺少独立记录

Status: needs-triage
Blocked by: 用户完成需求对齐并明确要求开始修改

## 用户反馈

用户指出目前身份资料只有别称，缺少“谁是谁妈、谁是学生会长、谁是谁女友、谁是谁宿敌”等身份与关系记录。

## 只读核实

- 当前 episode-candidate-schema.mjs 的 entity 有 name、aliases、evidence、visualForms，没有独立职务或人物关系字段。
- 消解的 identity 字段只处理实体与视觉归属及 reuse/new/pending，没有社会身份或两个人物之间的关系结构。
- 剧情 participants.role 是事件参与作用，不能当作两个人物之间的持久关系。
- series-assets.mjs 保存实体名称、类别和别称；相关文字可能保存在 scriptSetting 或证据里，但没有独立身份、关系记录。
- 五集林烟雨的证据已保存“我是学生会的副会长”“网恋三年”；不能宣称这些文字完全没有提取，也不能直接将角色的自述当成已经核实的事实。证据见 artifacts/full-chain-window-qa/evidence/044-linyanyu-before.json。
- 当前身份阅读仅汇总 entity.evidence 和 aliases.evidence，scriptSetting 另放造型描述，缺少身份、关系的明确呈现。

## 已确认需求与验收方向

区分别称、职务或社会身份、人物关系；关系明确双方、方向与依据，原文有限定或存在疑点时保留限定。用户可查看对应记录及原文，不必从大段设定自行寻找。称呼不能自动推导职业或亲属关系，不能仅因同场或亲昵用语建立恋爱关系。提取规则继续读取可编辑 MD，不把所举关系名称写成语义白名单。具体字段、跨集挂接与持久化方案仍需结合整体数据链规划。

当前仅记录与只读核查，没有新增实现或修改项目。
