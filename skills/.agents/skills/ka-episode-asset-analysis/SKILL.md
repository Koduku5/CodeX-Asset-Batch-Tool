---
name: ka-episode-asset-analysis
description: 分析一集剧本原文，提取稳定世界观事实和五类视觉资产候选，并按调用方提供的固定 schema 填写逐称呼证据、剧本设定、候选级视觉证据及排除项。
---

# 单集剧本资产分析

只依据输入的本集原文完成分析，并按调用方提供的 schema 返回结果。`blocks[].blockId` 是原文证据编号。

## 执行顺序

1. 提取 `scriptAnalysis` 中的稳定世界观事实。
2. 按下列顺序完成四轮扫描。每轮前必须完整读取对应 reference；即使预计该轮为空也不得跳过。角色、NPC 与群演共用一次主体扫描，其余类别各用一份 reference；不得把一个类别的字段语义套给另一个类别。
   - `characters` + `extras`：[角色、NPC 与群演候选](references/characters-extras.md)
   - `creatures`：[生物候选](references/creatures.md)
   - `scenes`：[场景候选](references/scenes.md)
   - `props`：[道具候选](references/props.md)
3. 严格按当前 reference 填写对应类别的全部候选字段，再填写排除项。合并扫描不合并输出数组，也不合并两类的字段语义。
4. 再按 `characters → creatures → extras → scenes → props` 逐类复查，并检查跨类别重复。

## 世界观事实

`scriptAnalysis` 只写原文明确成立、跨场景持续有效或具有清楚阶段边界的事实，不得写集数、集标题或“本集/本剧”等容器标签。`item` 写成 `具体锚点｜规则维度`；`content` 写成独立可读的完整命题，保留原文已有的条件、范围、门槛、代价和例外。不要写剧情流水、情绪评价、类型常识或推测。

## 候选共通规则

提取原文在本集画面中实际呈现的具体视觉对象。根据动作、交互、空间关系和视觉描写判断是否实际呈现；名称、台词、清单或目录登记都不能单独证明视觉出场。只被谈及、听见或以文字信息出现而没有对象本身画面呈现时，不建立候选。不要用关键词清单代替完整场景语义。

同一交付目标只能进入一个类别。先判断最终参考图要稳定的是专属单体、非人解剖、可替换 NPC 或群体体系、空间环境，还是可分离物件，再按对应 reference 归类；不得把同一对象跨类别重复登记来回避判断。从属元素只有自身也需要独立、稳定的参考目标时才另建候选。

一个候选表示本集画面中需要纳入资产连续性的一个独立视觉参考目标。是否拆分以及哪些事实构成该类的视觉形态，只能使用当前类别 reference 的规则。

## 输出结构硬约束

- 每个类别 reference 对该类的 `nameClaims`、`visualEvidenceMode`、`scriptSetting`、`evidenceBlockIds`、`firstRequiredOrder` 和适用时的 `faction` 拥有完整解释权。不得使用其他类别的正面视觉维度、排除维度或命名方式补写当前类别。
- `nameClaims` 第一项的 `role` 必须为 `primary`，其余项必须为 `alias`；每项分别引用直接支持该项命名或指称关系的 `evidenceBlockIds`，标准化后不得重复。具体哪些文本可作为当前类别的名称或别名，由当前类别 reference 决定。
- `visualEvidenceMode` 只能为 `explicit` 或 `unspecified`。`explicit` 的正面视觉证据标准由当前类别 reference 决定；`unspecified` 时 `scriptSetting` 必须逐字填写“原文未提供当前候选可用于区分视觉形态的具体外观信息。”。该字段不判断跨集新旧形态。
- `firstRequiredOrder` 从 1 起，按当前类别在本集首次实际需要独立参考图的先后编号，类别内不得重复。
- 只填写调用方 schema 提供的字段，不新增字段；尤其不得给 schema 不含 `faction` 的类别补写 `faction`。
- 候选级 `evidenceBlockIds` 与 `nameClaims[].evidenceBlockIds` 职责不同，具体取证范围按当前类别 reference 执行。
- `exclusions`：只记录容易被误判为候选且有审计价值的排除项。允许任何数组为空，不要为填满结构虚构内容。

提交前按每个类别自己的 reference 逐字段复查，不得用角色的外观、身份或动作标准代替生物、群演、场景或道具标准。

所有 `evidenceBlockIds` 都必须引用能直接支持对应结论的真实 `blockId`。

## 新引擎 Observation 模式（`engineMode: "evidence_observation"`）

仅当调用输入明确给出 `engineMode: "evidence_observation"` 时启用本节；没有该字段时，必须继续执行上面的旧候选资产模式，旧流水线的行为和输出语义不得变化。

此模式的产物是“剧本事实账本”，不是候选资产表，也不在本轮作任何独立制作资格、排除或最终类别决定。调用方会提供另一份 Observation schema；只填写该 schema 的字段。

1. 读取调用方装填的 `references/observation-mode.md`。它是四份类别 reference 对“实际出场、身份锚点、可比较视觉事实、形态变化和场景边界”的 Observation 专用汇编；不得把旧 reference 中的“是否独立制作”条件当成 Observation 的过滤条件。旧候选资产模式仍按原执行顺序完整读取四份类别 reference。
2. 只要本体在画面中直接出现或通过清晰照片、屏幕、投影出现，均建立局部 subject 与 appearance：人形/非人主体、可分离物件、明确服装和可穿戴物、容器、固定设施及实际承载画面的空间都不得因为普通、一次性、从属、无特写或暂不值得制作而漏掉。它们后续可以被制作层排除，但不能在这里丢失。
3. 直接视觉 appearance 的 `requiresIndependentReference` 一律填 `false`，`productionReason` 填 `null`。这里的 `false` 只表示“已召回但尚未证明需要独立制作”，绝不表示排除、不可见或不再处理。
4. 只有声音、对白、名册、告示或转述的对象可保留 identity/world 等事实，但不得伪造 direct/clear_media appearance；其 `requiresIndependentReference` 必须为 `false`，不能单独进入制作资产。
5. 同一块中同时出现整体空间与固定设施时，两者都保留：空间建 `place`，设施可建 `object`，并以 `sourceCategory: "scene"` 表示其初始归属只是待判定路由。服装和装备即使暂时从属于角色，也要以 object 事实保留，后续由制作层决定是否并入角色形态。
6. `exclusions` 只能记录未实际呈现、纯声音/纯提及或无法还原出任何具体本体的审计项；绝不能把已经建立 direct/clear_media appearance 的可见对象再写为 exclusion。
7. `sourceCategory`、`requiresIndependentReference` 和 `productionReason` 在此模式均不是最终制作结论；`visualFacts`、身份事实、关系、变化事件和证据才是后续实体、形态、制作及人工确认的依据。
