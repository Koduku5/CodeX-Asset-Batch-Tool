# 确定性编译器到 Observation 的输入合同

本 reference 解释唯一的 `engineMode: observation_delta_v3` 输入视图。集、场、Block、无损 offset 和明确语法 cue 是本地确定性结构，不需要模型重新猜测；普通声画分类与 Seed presence 是 advisory Assertion，Agent 应结合原文作开放语义判断。所有编译字段只用于高召回和证据路由，不是实体合并、形态拆分或制作资格结论。

## 输入结构

- `inputViewVersion` 固定为 `6`，`cv` 固定为 Clause Evidence Version `2`。
- `p` 是本包 ID，`n` 是 block 总数；本包绝不跨集，可以包含同一集的一个或多个完整场。
- `script` 每行以 `[正整数]` 开头。该数字是本包唯一证据引用；不得输出完整 block ID。
- `sc` 每行固定为 `[场序号,场标题块序号,地点,时间,内外景]`。每个 block 的场归属以 `b` 中的场序号为准，不要仅靠相邻文本猜场。
- `sp`、`pc` 分别是说话人和表演提示字典；`b` 中的索引从 1 开始，0 表示无。
- `b` 覆盖每一个 block，行格式固定为：
  `[块序号,场序号,块型,可见性,说话人序号,对白模式,动作标签串,表演提示序号,变化候选]`。
- `z`、`cm`、`df`、`dr` 共同构成编译器的只读 Fact/Candidate IR。它们先于 Agent 建立，Agent 不能删除、重写或用重复 subject 替代。
- `cl`、`ev`、`ar`、`sa` 是同一个 Packet 编译得到的 Clause/Event/Argument/Assertion 视图。它们只保存 offset、层级、候选锚点和本地提示，不重复正文。

## Clause-Scoped 语义视图

- `cl=[Clause序号,Block序号,semanticStart,semanticEnd,sourceStart,sourceEnd]`。区间均为 Unicode code-point 半开区间；Clause 按顺序必须逐字恢复 Block semantic text。
- `ev=[Event序号,Clause序号,tag码]`。首版 Event 可以与 Clause 同范围，但 Appearance、Delivery 和 Modality 判断都必须绑定 Event，不再继承整个 Block 的单一可见性标签。
- `ar=[候选或主体key,Event序号,sourceStart,sourceEnd,role]`，用于把同一 Event 内不同主体分别定位；候选锚点不是最终实体结论。
- `sa=[Event序号,subject或null,producer,authority,predicate,value,stance]`，是 Parser/Local 已追加的 Assertion。`HARD` 只表示明确语法 cue；`ADVISORY` 可以由 Agent 的 scoped 判断覆盖。
- Appearance 和视觉 Cue 使用 Event 序号；Alias、Fact、Relation、Change、Exclusion、Coverage 继续使用 Block 序号。Event 与主体必须在同一 Scene。

## 本地 Fact/Candidate IR

### `z`：确定性 subject seed

`z` 每行是 `[seedKey,领域,名称,初始类别,场序号,出现模式,证据序号数组]`。

- 领域：`a` actor、`o` object、`p` place。
- 初始类别：`c` character、`r` creature、`e` extra、`s` scene、`p` prop、`u` unknown。
- 出现模式：`d` direct、`v` voice_only、`m` mentioned。

seed 是本地已经能由结构或高置信显式句式确认的主体：场标题中的实际场景、场内/声音对白说话人、人物表提及、动作中明确的入场/离场主体、明确数量的可区分群体实例，以及持有、交付、穿戴等显式关系中的对象。它们不是跨集实体结论，也不是制作资格结论。

### `cm`：可裁决 noun/actor mention

`cm` 每行是 `[candidateKey,块序号,起始字符位,结束字符位,类型提示数组]`。

- `candidateKey` 以 `seed_` 开头时，指向已有 `z` seed 的一次文本提及。
- `candidateKey` 以 `cand_` 开头时，是本地从动作文本发现、但不能仅靠规则断定其语境身份的 noun span，例如服装、容器、固定设施、部件、媒介载体或抽象名词的歧义边界。
- `cand_` 不是 subject key，不能写进 `h/y/f/r/e`。先检查它是否是同场 seed 的修饰、部件或别称；只有确认是未覆盖的实际可见本体时，才在 `o` 建立 `new_` subject。

### `df` / `dr`：确定性事实与关系

- `df` 每行是 `[事实种类,subjectKey,谓词,原文事实短句,证据序号数组]`。它包括场景、场内说话人、voice-only/mentioned、明确数量、显式入场/离场等。
- `dr` 每行是 `[sourceSubjectKey,谓词,targetSubjectKey,原文关系短句,证据序号数组]`。它包括本地能够可靠识别的 `holding`、`transfers_or_places`、`wears` 与 `member_of` 等关系。
- `df/dr` 已由本地恢复到事实账本；模型只补机械规则无法可靠判断的复杂关系、身份、世界、视觉事实和变化，不得复述已有行。

## 编码

块型：

- `h`：场标题；
- `a`：无 △/▲ 前缀的普通场内动作；
- `s`：△/▲ 舞台动作；
- `d`：普通场内对白；
- `v`：OS/VO/电话/广播等非场内对白；
- `b`：括号媒介、UI、音效或转场说明；
- `c`：人物表/出场人物声明；
- `p` / `e`：集结构文本。

Block 级可见性（仅作输入提示与兼容展示，不能直接决定 Appearance）：

- `d`：编译器确认的直接/场景可见；
- `q`：普通场内视觉候选，仍需结合原文确定具体本体；
- `a`：纯声音；
- `m`：清晰屏幕或媒介画面；
- `x`：同块同时含直接画面、声音或媒介；
- `s`：镜头、转场、回忆标识等结构语义；
- `c`：条件性、预算或制作备注，不能当作已经发生；
- `u`：编译器无法确定，必须读原文；
- `n`：人物表、集结构等不能证明实际出场。

对白模式：`i` 场内、`o` 画外、`v` 旁白/内心、`p` 电话、`b` 广播、`r` 录制媒介、`s` 系统音。

动作标签：`p` 表演动作、`o` 物件交互、`f` 外观变化候选、`c` 镜头、`m` 屏幕媒介、`a` 声音、`t` 时序/转场、`n` 制作备注、`b` 括号说明。标签可并存；`f` 只要求记录变化证据，不直接决定新形态。

seed 是局部事实，不做跨场或跨集实体合并。同名 seed 可由后续实体层合并；不得因为名称相同在本层擅自删除。模型可直接在事实、关系和事件中引用 seedKey。只有需要增加 alias、identity anchor、视觉 cue、额外 appearance 或更准确的初始类别时，才在 `h` / `y` 中增强同一个 seed；不得另起 `new_` key 重复创建同场同名 seed。

## 编译器与模型的责任边界

编译器负责：集、场、场边界、场位置与时间、Block 类型、说话人、明确语法 cue、无损 Clause/Event offset、证据序号、稳定 ID 和原文；以及 `z/cm/df/dr` 中的高置信候选事实和关系。普通本地声画判断只作为 advisory Assertion。

模型负责：在 Event 范围内判断主体是否直接出现、仅媒介出现、仅声音或仅提及；判断开放式 delivery/modality；裁决候选是否指向实际可见本体；补充别名、身份链、复杂关系与变化，以及本地候选之外确实可见的开放世界主体。模型通过 Appearance 和 `s` 追加 decisive Assertion，不改写原 Assertion。

以下冲突不得强行修正：

- Block 的 `a/n/c/s` 提示不能单独支持 direct appearance；
- Block 的 `m` 提示不自动证明真人或本体直接入画；
- 一个 appearance 的证据不得跨场；
- 人物表、告示、名单和对白提及不能单独证明本人出现；
- 编译器为 `u` 或 Assertion 为 advisory 时必须阅读原文；仍不确定则把该 Block 放入 `u`，不得虚构主体闭合 coverage。
