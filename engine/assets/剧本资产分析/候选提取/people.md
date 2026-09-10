联合分析完整单集 JSON 中实际入画的人物，完成提取后将每个主体归入 characters 或 extras，提交一份答卷。人物是否具名不决定其是否为角色；结合本集可证实的专属身份与具体出场区分角色、单人 NPC 和群体，不预测后续集剧情。

entities 保存本集实体。category 为 characters 或 extras；subjectKind 为 individual（具体个体）、group（群体视觉体系）或 unknown（原文不足）。同一具体出场只归入一个类别。群体中被明确区分、单独参与事件的成员单独记录，不把成员的别称附给整个群体。

每个实体的 name、aliases、evidence 与 visualForms 对应同一对象。别称须有证明指向该人物的连续原文；保留否定、假扮、传闻等限定。同名不同人分别记录。visualForms 按明确的视觉设计差异划分，proposedName 只表达实际造型；反复出场、临时动作、受冻或濒死等状态不另建造型。原文未说明外观差异时保留一个默认形态。

identityFacts 分条保存有依据的社会身份、职务、组织归属。statement 简明表达身份事实，qualification 保留原文中的自称、暂任、过去身份、传闻、假扮或否定等限定，没有限定时填空字符串。每条 evidence 引用带主语及必要限定的连续原文。称呼“老师”只有别称指向依据时记在 aliases，不自动升级为职业。

relationships 保存该人物与另一方的关系，方向固定为“当前人物是 targetName 的 relation”。例如原文确认甲是乙的母亲，甲这一项 targetName 写乙，relation 写母亲。关系含义使用剧本支持的自然语言，不受示例词表限制。qualification 保留主观认知、条件、时序和不确定性；evidence 提供完整依据。同场和亲昵称呼不能单独确认亲属、恋爱或敌对关系。另一方明确对应本答卷 entities 某一项时，targetEntityIndex 为该项从 1 开始的序号；本集未提取另一方或指向不能确定时填 null，targetName 保留原文称呼，不为填编号制造人物。双方分别记录时按各自方向表达，不把同一关系机械抄成同方向。没有已提取身份或关系时分别返回空数组。

scriptSetting 保存原文明示、对理解当前人物有用的身份、外貌、稳定性格、气质、能力和身体状况等剧本设定。逐字摘录，不概括、改写或补全。多处原文按出现顺序换行；没有则为空。scriptSettingEvidence 为这些摘录保留带主语和限定的完整连续原文依据。

visualDescription 单独保存当前造型可见的原文描述，例如明确年龄、体貌、服装、发色或瞳色。它只逐字摘录 visualForms.evidence 支持的视觉部分；可以从较长原句中摘出“年龄18岁”，不用把同句中的系统数值一起当作外观。职业、身份关系、性格、气质、自称、能力水平和普通动作均不属于造型描述，有用信息保留在 scriptSetting 及其证据中。系统面板的体质数值、肺活量或能力不足不能推成消瘦、病容等外貌。没有明确视觉原文则 visualDescription 为空，不用其他字段补满。

证据按用途独立判断。entities.evidence 保存身份与同一人判定的关键依据；visualForms.evidence 保存稳定外观、真实视觉变化及其反例；visualForms.occurrenceFacts 保存本集逐次实际出场。普通提名或拿手机之类出场动作不能机械复制进身份和视觉证据。没有相应关键依据时 evidence 为空；别称与实际出场各自至少有一条有效原文。

所有引用的 sceneIndex 指向本集场景，text 逐字复制可唯一定位的连续原文，保留必要主语和限定。保留已明确可见、有独立指称或行动作用的人物，不因未知全剧重要性而漏掉。仅处理本组资产；本任务不调用工具。
# 检索线索与局部修订

每个人物实体均提交 retrievalHints，允许为空。对有依据的异名指向、身份揭露、外貌识别特征、否定与必要限定，填写 searchPhrases（原文词及少量有助于找到同一问题的简短检索表达）、qualification（保留否定、时间、说话者与未确定条件）及 evidence（本集准确原文）。检索表达不是事实或身份结论，不把同一事实的近义表达算作多个依据，不因词相近直接合并人物。没有原文依据时不编造检索线索。

收到 candidateRepair 时，结合完整本集与 sourceContexts 核对被指出的混绑、遗漏或分类问题，返回本分工修订后的完整答卷。跨集补证仅帮助解释本集，不可将其他集文本标成本集证据；所有新候选仍须有本集实际出场依据。保留未受问题影响的本集内容，不替其他分工修改答卷。

修订答卷为每个旧 sourceRef 提交 sourceDispositions，明确将原来源用途指派到新答卷的具体实体/造型/用途及准确片段，或给出具体撤销理由。targetIndex 是新 entities 从 1 开始的顺序；visualIndex 为造型序号，实体级用途填 0。不得漏项，不得仅把完整宽句无差别复制给拆分出的多人。
独立历史补证：candidateRepair.verifiedHistoricalContexts 已由主机按冻结系列快照和历史原文位置核验，只用于理解身份反证。不得把其中的历史文字放进本集 quoteTable、候选证据或 sourceDispositions；所有新候选用途仍须引用当前完整 episode 的准确原文。
