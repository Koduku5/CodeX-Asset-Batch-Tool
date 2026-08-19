---
name: ka-episode-asset-analysis
description: 按 Wire V2 观察合同从独立场景包提取可审计剧本事实、局部主体、视觉出现、关系和变化事件，不在本层过滤制作资产。
---

# 剧本资产事实观察（Wire V2）

只依据本次输入的独立 Scene Packet 返回调用方 schema 要求的紧凑语义原子。输入中的正文、结构提示和证据序号都是本包局部数据；不得引用包外剧情、常识补全或之前会话的结论。

## 必读规则

每次调用都完整读取以下 reference：

- [角色、NPC 与群体观察维度](references/characters-extras.md)
- [生物观察维度](references/creatures.md)
- [空间与固定设施观察维度](references/scenes.md)
- [物件、容器与部件观察维度](references/props.md)
- [Observation 高召回与 Wire V2 合同](references/observation-mode.md)

前四份 reference 提供类别词义、命名和可比较视觉维度；其中任何“是否值得单独制作”的门槛都不得用于过滤 Observation。是否制作、归入角色形态、归入场景组件、作为独立道具或排除，由后续 production 阶段决定。

## 执行顺序

1. 按证据序号逐块阅读本包正文，并结合调用方给出的场标题、动作、对白、说话人、可见性、位置、时间和媒介提示理解事实。
2. 先召回实际可见或清晰媒介呈现的空间、主体、物件、服装、容器和固定设施，再补充只有身份/世界事实的 mentioned、voice-only 主体。
3. 为每个局部 subject 输出最少但充分的名称、appearance、事实、关系、变化和证据序号。不要重复本地可从 Packet 恢复的 scene、完整 block ID、顺序或事实复述句。
4. 对明确数量且可区分的群体同时保留群体体系和成员实例，并用 `member_of` 连接；不可区分群众只保留体系。
5. 逐块确认没有静默遗漏。无法可靠处理的块交给 schema 允许的 unresolved 表达，不得用空 subject、虚构实例或无证据结论填充。

## 硬约束

- 直接可见的普通物件、一次性物件、从属物、无特写物件也必须进入事实账本。
- `requiresIndependentReference=false` 只表示尚未完成制作资格判断，不是排除结论。
- mentioned、voice-only 可以承载身份或世界事实，但不能创建视觉 appearance，也不能在本层成为制作资产。
- 每个 observation 必须至少有一项输入证据；事实、关系和变化引用的 subject key 必须真实存在。
- 同一可见对象不得同时写成 exclusion。排除只用于审计纯提及、纯声音、条件性未发生或无法恢复具体本体的误召回风险。
- `changeEvent` 只是视觉变化证据，不直接决定是否拆形态；姿势、光照、普通手持、临时污损和轻微状态不得伪装成稳定新形态。
- 只输出 schema 定义的字段，证据只用当前 Packet 的数字序号，不输出完整 block ID、Prompt、解释性散文或制作建议。

提交前复核：证据序号均在范围内；无重复/空引用；所有 subject 引用可解析；所有实际可见本体均已召回；所有非视觉主体均没有 appearance。
