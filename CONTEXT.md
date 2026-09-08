# Asset Pipeline

This context describes how screenplay evidence becomes the asset catalog consumed by production and generation workflows.

## Language

**资产名称**:
当前生产资产的名称；`小明（校服）` 已同时表达主体“小明”和造型“校服”。外部资产表以资产 ID、资产名称、制作说明为三项必要资料，不因没有独立主体列和造型列而成为“旧表”。

**Candidate Queue**:
Per-episode entities and their distinct visual forms, including verbatim Script Settings and Key Evidence. Repeated appearances are not independent entities or visual forms.

**实体**:
同一剧本系列中同一个人或对象；别名、代号和不同视觉不自动产生新实体。同名对象也不自动属于同一实体。

**视觉资产**:
一个实体的一种已确认视觉设计。服装、形态、瞳色等设计差异可以形成不同视觉；出场动作、受冻或濒死等状态本身不构成独立视觉。

**图库自由造型（旧方案）**:
此前在正式资产清单之外登记、拥有独立主图和图片版本的外观设计。本轮方向不再通过预设衍生创建此类独立造型或自动登记为后续季复用对象；预设生成的补充图片继续归属原资产。

**图片版本**:
某一造型主图或某份补充图片的一次生成、返修结果。礼服和铠甲是不同造型，独立衍生产物具有各自的返修历史，来源图片不因此成为该产物的历史版本。

**参考图片**:
一次返修或衍生明确使用的具体图片版本，可以来自造型主图、三视图等补充图片，也可以是从历史中选定的有效版本。参考来源说明依据哪张图片制作，不表示新产物属于来源图片的返修历史。

**返修审核模式（规划中）**:
将图库大图详情中的历史版本集中展开的浏览与操作模式，主要操作为采用和删除，也能针对眼前版本继续返修。采用的图片成为对应当前图片，未删除的其他版本仍属于原资产的历史；以资产名、造型和稳定返修序号辨认各次结果。

**系列资产库**:
仅在开启跨季管理后使用的已确认共享实体与视觉集合。不在某一季出现的历史视觉仍然存在，后续季可再次引用；运行图片处理预设本身不建立新的复用资产身份。

**本季图库**:
当前项目使用或创建的造型及其图片集合，按实体组织；普通项目也具有该图库，启用系列管理后其范围对应本季。

**系列图库**:
同一系列历季已登记造型的浏览范围，不表示每一季都使用或保存了其中全部图片。

**图库导出（规划中）**:
将当前图库的主图和衍生产物整理成可交付的图片文件集，按项目名称及资产类别分文件夹，文件名暂按“ID＋名称”，与本季图库和资产表编号对应。衍生产物在名称后追加用途，如“CHAR-001-EP1-S01_小明（校服）-三视图”。

**本季使用清单**:
本季正式资产与系列实体、视觉及已确认版本之间的引用关系，不是历史资产的整份复制。

**复用资产（工作台规则）**:
本季沿用的既有已确认视觉资产，在工作台中名称、造型和制作说明只读；本季编号的 EP 反映本季首次出场，S 保留资产来源季。本季出场事实及剧情依据关联同一资产，不建立一份可独立改写的本季资产定义。

**来源资产 ID**:
视觉资产在来源项目中的原始编号，例如 `CHAR-001-EP1-S01`，用于说明来源并保留原项目记录。后续季使用该资产时，其本季编号中的 EP 可以不同，不代表创建了另一个视觉资产。

**本季资产编号**:
资产在当前季使用的公开编号，中间序号按本季同类别的制作清单顺序连续编排，EP 表示本季首次出场集数，S 表示资产来源季。来源为 `CHAR-001-EP1-S01` 的资产，在第二季角色清单排第 50 位、首次于第 30 集出现时，本季编号为 `CHAR-050-EP30-S01`，仍关联同一复用资产。

**默认形态**:
某实体日常、基础或最常见的已确认视觉。由 Agent 结合剧本判断并允许人工修正。已确认同一对象、没有新外观描述时复用唯一明确的历史默认形态；默认不唯一时待审核。

**临时主图（历史称呼）**:
旧流程复制到目标造型下的参考图片；只表达制作参考，不属于目标造型已采用的主图，也不表示该造型完成。

**参考造型**:
为目标造型提供身份、形体或画风依据的已有造型。参考造型的图片不代表目标造型已经完成。

**衍生出图（新规划）**:
勾选已有资产的主图并点击预设，按各自主图批量生成三视图等补充图片。结果归属于原资产及造型，可继续返修并保留版本；该入口不指定另一目标造型、不创建独立资产或把结果登记成新的跨季复用造型。

**衍生预设（新规划）**:
归属于当前整套预设的可复用图片处理指令、输出用途和画幅，随整套预设切换，也可单条保存、删除、导入及导出；模型沿用已有出图配置。执行衍生只选择已保存预设，同一资产重复应用同一预设时，结果属于同一项补充图片的不同版本。

**默认三视图预设（新规划）**:
软件随默认整套预设提供的角色三视图处理内容，与用户衍生预设采用相同的管理和切换规则。使用中的副本可修改或删除，软件自带的原始模板可用于重新添加。

**已定主图**:
某一造型在图库当前采用的主图片，包括该造型自动采用的首张成功图片及后来明确采用的替换图片。历史版本、未采用候选和三视图不因此成为另一套已定造型。

**跨季独立选图**:
本季接入来源已定主图时，创建独立图库记录和本地文件。来源更新只提示；用户主动接受后才切图。中间季的本地改图不改变来源资产的权威主图。

**Key Evidence（关键证据）**:
支持身份、别名、视觉设定、变化或反例的准确原文摘录，附原文版本与位置。它保留判断所需限定，不是逐次出场日志。

**剧情事件**:
剧本中改变行动、目标、信息或关系的事情，包含原文依据和参与对象在当时的指称及作用。事件可以没有新增资产或再次提名的对象，参与指称也不代表已确认的跨集实体身份。

**Script Setting**:
A verbatim, source-backed collection of screenplay passages that explicitly state the asset's appearance, identity, or other stable visual facts. It is preserved without summarization, paraphrase, or production-design inference and is not an occurrence log.
_Avoid_: Appearance setting, occurrence facts, production notes

**Occurrence Fact**:
A source-backed fact tied to one actual occurrence of an asset in an episode and scene. Occurrence Facts are normalized detail records linked by Asset ID; they are not appended repeatedly to Script Setting.
_Avoid_: Script setting, inferred mood, production notes

**Occurrence Facts Catalog**:
The dedicated `出场事实.json` projection written when the Approved Asset Queue is sealed. It binds every Occurrence Fact to the final Asset ID and its source Identity Seal, while remaining separate from Current Formal Assets and the final workbook.

**Merge Result**:
The cross-episode entity and visual-form assignments proposed after all episode candidates are available. Entity identity and visual reuse are distinct judgments; uncertain items can still require human review.
_Avoid_: Formal assets

**Review Draft**:
The editable human-review view of merge results before all uncertainties have been resolved.

**Approved Asset Queue**:
The reviewed and sealed asset identities, names, categories, Script Settings, Occurrence Facts, and source relationships. Internal asset IDs include the 1-based first-appearance episode suffix (for example, `CHAR-001-EP1`). It does not yet contain production notes and is not the current formal asset catalog.
_Avoid_: Current formal assets, final assets

**Current Formal Assets**:
The current production asset catalog, established by completed analysis or a successful external asset workbook import. Imported manual corrections are current production content; earlier analysis records are evidence, not a competing source allowed to overwrite those corrections.
_Avoid_: Approved asset queue, merge result

**外部资产表导入**:
将用户提供的资产表作为当前生产资料纳入项目的操作。用户修正 AI 提取结果后再次导入，表达的是采用修正后的内容。

**最终出图队列**:
一次生产采用的资产内容、出图配置与最终生成请求的任务集合。它记录这次实际按什么生成，不等同于最初的 AI 提取结果。

**出图队列工作台（规划中）**:
出图前审核、核实并修改本季制作内容的两阶段工作区：先对照处理 Agent 歧义、核对队列并发起世界观及制作说明生成，再核对和修改本季新制作内容直到最终锁定。复用资产以来源资料只读展示，已提取的剧本段落、出场事实和剧情重要性依据用于就地核实。

**锁定出图队列（规划中）**:
用户结束本轮资产内容与关系核实、确认采用该结果并制作资产表的动作。出图参数随后在监听界面的配置出图设置中处理；锁定本身不启动图片生成。

**Final Excel**:
The human-readable workbook generated from Current Formal Assets. Each asset sheet contains only Asset ID, Asset Name, Production Notes, and verbatim Script Setting. Occurrence Facts remain available in the dedicated Occurrence Facts Catalog and are not expanded into workbook rows. It is the terminal deliverable of the screenplay asset pipeline.

## Workflow

Each UI stage is independently executable and consumes only the preceding durable artifact:

1. **剧本切分** normalizes the screenplay and materializes one structured JSON document per episode.
2. **分析与消解** runs concurrent per-episode extraction followed by parallel related-entity/visual comparisons. Previously frozen six-episode plans retain their legacy protocol.
3. **人工审核** edits the merge result, seals the Approved Asset Queue, and atomically writes the Occurrence Facts Catalog; it does not publish Current Formal Assets.
4. **世界观总览** reads the sealed Approved Asset Queue and the complete normalized screenplay, and only publishes the world overview.
5. **资产设定** generates non-empty production notes and then atomically publishes Current Formal Assets.
6. **Excel 制表** reads only Current Formal Assets and produces the terminal workbook.
7. **资产出图** is a downstream user-configured workflow outside the screenplay-to-Excel pipeline.
