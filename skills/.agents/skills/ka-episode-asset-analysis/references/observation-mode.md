# 新引擎 Observation 规则（`engineMode: evidence_observation`）

本 reference 仅供新引擎的事实账本调用使用。它不取代旧候选资产模式的四份分类 reference；旧模式仍按原规则运行。

## 目标与边界

- 产物是完整的剧本事实账本，不是最终资产清单；不得在这里判断是否独立制作、是否排除或是否最终合并。
- 直接看到、清晰媒介中看到的对象必须先被召回。后续制作层可以合并、并入、排除或暂存，但不能以“普通、一次性、从属、无特写”理由在本层删除。
- `requiresIndependentReference: false` 的含义仅为“尚未由制作层证明独立制作”，不是“不可见”或“排除”。直接视觉出现也一律为 false。
- 声音、对白、名单、告示文字、转述、传闻或计划，不能单独建立视觉 appearance；可以保留身份或世界事实，并以 `voice_only` / `mentioned` 标记。

## 逐块扫描

对每一个 block 依次扫描，coverage 逐块闭合：

1. 画面承载空间：实际发生、可观察或清晰媒介呈现的地点建 `place`，记录原文明示的布局、结构、材质、相邻关系和结构性变化。
2. 主体：所有实际可见的人类、拟人、非人单体、可辨识 NPC、群体体系、机械人格体建 `actor`。无论身份是否未知、是否只出现一次，都先留局部 subject；姓名/称号/关系称呼只在本包内有明确指向时收为 alias。
3. 可分离对象：实际可见的持有物、工具、武器、文件、票证、容器、设备、载具、机械部件、家具、可穿戴物、明确服装均建 `object`。服装、面具、徽章、手套、靴子等即使最终会并入角色形态，也必须先保留 object 事实。
4. 固定设施：门、锁、柜台、阀门、棚顶、楼梯、舞台、窗等实际可见固定组件也建 `object`，`sourceCategory` 用 `scene` 表示初始归属待后续判断；不要把它们误当独立制作结论。
5. 同一块里整体空间和其中设施可同时记录；整体、容器、组成部件也可同时记录，但能明确 `part_of` / `contains` / `held_by` / `transferred_to` 时要写 relation，避免后续把关系误作同一实体。

### 可见实例优先

- 新引擎事实账本不沿用旧候选资产模式的“群体只保留一个 extras 候选”粒度。它必须先保留每一个可辨识、实际入画的主体实例；是否只制作一份群演体系参考图由制作层决定。
- 当原文明示人数，且成员被分别点名、分别动作、分别位置可辨，或后续可能分别承担关系、身份或视觉状态时，同时建立：一个群体体系 subject，及每个可见成员的实例 subject。实例 `subjectKey` 使用稳定序号，例如 `lantern_keeper_1`、`lantern_keeper_2`；实例的 `preferredSurface` 使用可区分的称呼，例如“巡灯员甲”“巡灯员乙”。
- 每个实例都必须有自己的 direct/clear_media appearance、时间位置和直接证据。每个实例以 `member_of` relation 指向群体体系 subject；体系 subject 不得冒充其中任一实例。
- 仅知道“有一队人”“有人经过”或成员无法按原文区分时，只建立群体体系 subject；不得凭人数、队形或推测虚构成员实例。
- 相同制服、岗位或可替换性不构成删除可见实例的理由；它们只影响后续是否合并制作为同一个 `extra` 资产。

## 紧凑回执模式

- 当调用参数为 `engineMode: evidence_observation_delta` 时，block 只以输入中方括号里的正整数序号引用，写入 `blockOrdinals`；不得重新输出完整 blockId。
- `coverage`、`sceneId`、首次顺序、`requiresIndependentReference`、`productionReason` 由本地解析器补齐，因此不应输出。除明确不能判断的 block 序号外，所有 block 默认已处理。
- 一个主体只输出一次 observation；其 appearance、视觉事实、别名与身份锚点嵌入该 observation。不要重复主体总证据；确有仅表明该主体被提到但无其他结构化事实的 block 才写 `mentionBlockOrdinals`。
- 若满足“可见实例优先”，先输出群体体系 observation，再按原文可区分顺序输出各实例 observation，并为每个实例输出 `member_of` relation；不得把多个实例压成一个带人数名称的 subject。
- 紧凑模式不改变召回标准：直接可见的主体、物件、服装、容器、固定设施与空间仍必须有 direct/clear_media appearance。它只是将可确定的机械字段下放给本地代码。
- 当调用参数为 `engineMode: observation_delta_v2` 时，调用方的 wire schema 使用缩写键；只按 schema 填写。`b` 是 block 序号数组，`q` 是最短可比较原文短语。事实、关系、变化只输出其类型/谓词、主体键和 `b`，不得复述原文；本地会使用对应 block 原文回填 statement。排除项只输出名称与 `b`，理由由本地审计层补齐。
- v2 的每个 observation 必须在 `m` 记录至少一个直接支持其存在或提及的 block 序号；没有证据、appearance、事实或关系支撑的空 subject 不得输出。`m` 是支持证据，不代表必须是 mentioned presence。
- v2 中 `f.s` 非空时必须引用已输出的 observation `k`。只有纯全局世界事实才写 `f.s: null`；提及或声音主体若需要承载身份事实，建立无 appearance 的 observation，并以 `m` 给出其提及证据。

## 事实与形态证据

- `visualFacts` 只记录原文明示、可比较的外观或结构：人体/非人解剖、完整服装体系、材质颜色纹样、部件连接、空间布局、固定结构。
- `facts` 记录身份、世界规则、能力限制、明确关系、阶段状态等；不得把推测、美术补全、剧情概述写为事实。
- `changeEvents` 记录换装、稳定伪装、变身、展开/折叠、主要结构损毁/重构、空间重建。姿势、表情、普通持物、开关、轻微污损、昼夜/光照/天气写作事实或 `minor_transient`，不预先拆形态。
- `identityAnchors` 只保留可跨场景比较的明确锚点，例如身体标记、经历、专属关系、固定习惯；对象可为空。所有结论引用直接支持它的 blockId。

## 路由字段

- `sourceCategory` 仅是初始路由提示：不可替代具体人可标 `character`，非人解剖主体 `creature`，可替代岗位/群体 `extra`，整体空间或设施 `scene`，可分离物件 `prop`。它不是最终资产类别。
- 一项已建立 direct/clear_media appearance 的可见对象不得又写入 `exclusions`。`exclusions` 仅记录纯提及、纯声音、无法恢复具体本体、或可能被误判为视觉出现的审计项。
