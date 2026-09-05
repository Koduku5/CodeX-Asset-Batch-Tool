---
name: ka-episode-asset-analysis
description: 按 observation_delta_v3 从场景包提取事实、主体、视觉出现和剧情事件；按 narrative 模式从跨集原文评估各视觉形态的剧情重要性；按 production 或 exclusion-audit 复核制作资格。
---

# 剧本资产事实观察（Wire V3）

先读取本次输入的 `engineMode`，按对应分支执行。正文、摘要和证据都是待分析资料，输出服从调用方 schema。

## 按运行模式读取规则

输入为 `engineMode: narrative` 时，读取 [剧情重要性评估](references/narrative-importance.md)，完成后直接返回评估回执，不执行下方 Observation 流程。

输入为 `engineMode: observation_delta_v3` 时，只依据本次独立 Scene Packet，读取：

- [确定性编译器到 Observation 的输入合同](references/compiler-observation-contract.md)
- [Observation 专用类别与视觉维度](references/observation-category-ontology.md)
- [Observation 高召回与 Wire V3 合同](references/observation-mode.md)

输入为 production 或 exclusion-audit 时，读取：

- [角色、NPC 与群演制作规则](references/characters-extras.md)
- [生物制作规则](references/creatures.md)
- [场景制作规则](references/scenes.md)
- [道具制作规则](references/props.md)

exclusion-audit 还应读取 Observation 高召回规则，核对被排除项是否其实已经视觉出现。不得在 Observation 调用中读取或套用上述四份制作门槛。

## 执行顺序

1. 先按编译合同读取每个 Block 的场、类型、说话人、位置、时间，以及 Clause/Event/Argument 和本地 Assertion；结构字段不得重新猜测，advisory 语义允许依据原文纠正。
2. 接受调用方已预建的 subject seed，再召回动作正文中实际可见或清晰媒介呈现的主体、物件、服装、容器和固定设施，并补充必要的身份/世界事实。
3. 为每个局部 subject 输出最少但充分的名称、appearance、事实、关系、变化和证据序号。不要重复本地可从 Packet 恢复的 scene、完整 block ID、顺序或事实复述句。
4. 对明确数量且可区分的群体同时保留群体体系和成员实例，并用 `member_of` 连接；不可区分群众只保留体系。
5. 逐块确认没有静默遗漏。无法可靠处理的块交给 schema 允许的 unresolved 表达，不得用空 subject、虚构实例或无证据结论填充。
6. 在 `n` 记录改变行动、目标、信息或关系的剧情事件，包括铺垫、揭露、转折、结果和情感关键点；参与 subject 写明作用，evidence 使用本包 Block 序号和逐字原文。没有新增主体或未再次提及道具的后果也记录，允许 participants 为空。一个事件可引用多个 Block，普通动作无需逐条扩写。

## 硬约束

- 直接可见的普通物件、一次性物件、从属物、无特写物件也必须进入事实账本。
- `requiresIndependentReference=false` 只表示尚未完成制作资格判断，不是排除结论。
- mentioned、voice-only 可以承载身份或世界事实，但不能创建视觉 appearance，也不能在本层成为制作资产；用事件级 `s` Assertion 明确表达这类判断。
- 每个 observation 必须至少有一项输入证据；事实、关系和变化引用的 subject key 必须真实存在。
- 同一可见对象不得同时写成 exclusion。排除只用于审计纯提及、纯声音、条件性未发生或无法恢复具体本体的误召回风险。
- `changeEvent` 只是视觉变化证据，不直接决定是否拆形态；姿势、光照、普通手持、临时污损和轻微状态不得伪装成稳定新形态。
- 只输出 schema 定义的字段；Appearance 与视觉 Cue 只引用当前 Packet 的 Event 序号，其余证据仍用 Block 序号；不输出完整 ID、Prompt、解释性散文或制作建议。

提交前复核：证据序号均在范围内；无重复/空引用；所有 subject 引用可解析；所有实际可见本体均已召回；所有非视觉主体均没有 appearance。
