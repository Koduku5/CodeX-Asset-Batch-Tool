# Observation 高召回与 Wire V3 规则

本 reference 是当前资产引擎唯一的剧本事实观察合同。Observation 专用类别本体只提供类别词义、命名和视觉维度；生产资格 reference 不参与本阶段，任何独立制作门槛都不得用于过滤本事实账本。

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
- 当画面动作原文明示两个或三个人实际入画，且使用了可稳定识别的岗位/群体称呼时，即使成员暂时共同行动，也同时建立：一个群体体系 subject，及每个可见成员的实例 subject。成员被分别点名、分别动作、分别位置可辨，或后续可能分别承担关系、身份或视觉状态时同样适用。实例 `subjectKey` 使用稳定序号，例如 `lantern_keeper_1`、`lantern_keeper_2`；实例的 `preferredSurface` 使用可区分的称呼，例如“巡灯员甲”“巡灯员乙”。
- 每个实例都必须有自己的 direct/clear_media appearance、时间位置和直接证据。每个实例以 `member_of` relation 指向群体体系 subject；体系 subject 不得冒充其中任一实例。
- 仅知道“有一队人”“有人经过”或成员无法按原文区分时，只建立群体体系 subject；不得凭人数、队形或推测虚构成员实例。
- 相同制服、岗位或可替换性不构成删除可见实例的理由；它们只影响后续是否合并制作为同一个 `extra` 资产。

### 称呼不是一律等于稳定 alias

- 对话中对当前可见主体的专属称呼、误称或化名即使被本人否认，只要该称呼在此处明确指向该主体，仍可作为“同一指称”alias，身份真假另写 fact。
- 原文明说“任何人/所有人/戴某种标志的人今晚都可以这样叫”的舞会称谓、临时席位名、通用口令不是稳定 alias；不得因为一次招呼把它挂到角色的跨集别名账本。
- 称呼证据不得另建一个 direct actor。目标已是 `z` 中可见 seed 时应增强该 seed；确实无法确定目标时保留提及/审计，不得在排除反审计中复制一个描述性角色主体。

## Wire V3 紧凑回执

- 当前调用固定为 `engineMode: observation_delta_v3`、`inputViewVersion: 6` 和 Clause Evidence Version `2`。先按 compiler-observation-contract 读取 `z/cm/df/dr` Fact/Candidate IR 与 `cl/ev/ar/sa` Clause-Scoped 辅助视图。Appearance 和视觉 Cue 引用 Event 正整数序号；其余证据仍引用 `script` 方括号内的 Block 正整数序号，不得重新输出完整 ID。
- `coverage`、scene、首次顺序、`requiresIndependentReference`、`productionReason` 和可从原文恢复的陈述由本地解析器补齐，因此不应输出。
- `z` 中的 subject seed 已由本地建立，其中也可能包含由明确两/三人动作确定的群体体系与甲/乙/丙实例；对应 `member_of` 关系由本地补齐。`df/dr` 也已落本地事实账本。可直接在事实、关系和事件里引用 seedKey；只有需要增加别名、锚点、视觉 cue、额外 appearance 或初始类别时才用 `h/y` 增强同一 key，不得另起 key 复制 seed。
- `cm` 中 `cand_` 是本地发现的待裁决 noun span，不是 subject key。它可能是已有 seed 的修饰、部件或别称；先绑定/增强已有 seed。只有确认是没有 seed 覆盖的实际可见本体时，才在 `o` 中用 `new_` key 建 subject。模型不得用 `cand_` 作为 `h/y/f/r/e` 的主体引用，也不得逐条复述 `df/dr`。
- 一个主体只输出一次 observation；appearance、视觉事实、别名与身份锚点嵌入该 observation。不要重复主体总证据。
- 若满足“可见实例优先”，先输出群体体系 observation，再按原文可区分顺序输出各实例 observation，并为每个实例输出 `member_of` relation；不得把多个实例压成一个带人数名称的 subject。
- 调用方的 wire schema 使用缩写键；只按 schema 填写。`p.e` 与 `q.e` 是 Event 序号数组，其他位置的 `b` 是 Block 序号数组，`q` 文本字段是最短可比较原文短语。事实、关系、变化只输出其类型/谓词、主体键和 `b`，不得复述原文；本地会使用对应 Block 原文回填 statement。排除项只输出名称与 `b`，理由由本地审计层补齐。
- 每个新建或增强 observation 必须在 `m` 记录至少一个直接支持其存在、提及或增强事实的 Block 序号；没有证据、Appearance、事实或关系支撑的空 Subject 不得输出。`m` 是支持证据，不代表必须是 mentioned presence。
- `f.s` 非空时必须引用 `z` 中的 seedKey 或已输出 observation 的 `k`。只有纯全局世界事实才写 `f.s: null`；非 Seed 的提及或声音主体若需要承载身份事实，建立无 Appearance 的 observation，并以 `m` 给出证据。

### Event 级语义判断

- `h.p[*].e` 与 `o.p[*].e` 表示该主体在对应 Event 中明确 `direct` 或 `clear_media`；同一 Appearance 内的视觉 Cue 也用自己的 `e` 定位。不要因同 Block 另一句有声音、屏幕或转场，就污染该主体所在 Event。
- 每条 Appearance 会被本地转换成 decisive `SUBJECT_PRESENCE` Assertion。不要再在 `s` 重复同一 direct/clear_media 判断。
- `s=[{g,e,p,v,a}]` 用于追加事件级纠正：`g` 是 seed/new subject；当 `p=modality` 时可以为 null。`p` 只能是 `presence/delivery/modality`，`a` 只能是 `support/refute`。
- `presence` 可表达 `direct/clear_media/voice_only/mention_only/absent`；`delivery` 可表达场内、OS/VO、电话、广播、录制媒体、系统音、文字消息或内心独白；`modality` 是可并存的 visual/audio/media/structural/conditional。
- Delivery 不推出人物是否出镜。OS、电话、广播、文字消息主体只有在原文另有同 Event 或同 Scene 的直接视觉证据时才能有 Appearance。
- Parser/Local 的 `sa` 是结构 cue 或 advisory 提示，不是要求模型照抄的最终答案。Agent 依据原文作 decisive 判断；如果没有判断，不要输出 abstain，也不要为了覆盖率虚构结论。

## 事实与形态证据

- `visualFacts` 只记录原文明示、可比较的外观或结构：人体/非人解剖、完整服装体系、材质颜色纹样、部件连接、空间布局、固定结构。
- `facts` 记录身份、世界规则、能力限制、明确关系、阶段状态等；不得把推测、美术补全、剧情概述写为事实。
- `changeEvents` 记录换装、稳定伪装、变身、展开/折叠、主要结构损毁/重构、空间重建。姿势、表情、普通持物、开关、轻微污损、昼夜/光照/天气写作事实或 `minor_transient`，不预先拆形态。
- `identityAnchors` 只保留可跨场景比较的明确锚点，例如身体标记、经历、专属关系、固定习惯；对象可为空。所有结论引用直接支持它的 blockId。

## 路由字段

- `sourceCategory` 仅是初始路由提示：不可替代具体人可标 `character`，非人解剖主体 `creature`，可替代岗位/群体 `extra`，整体空间或设施 `scene`，可分离物件 `prop`。它不是最终资产类别。
- 一项已建立 direct/clear_media appearance 的可见对象不得又写入 `exclusions`。`exclusions` 仅记录纯提及、纯声音、无法恢复具体本体、或可能被误判为视觉出现的审计项。
