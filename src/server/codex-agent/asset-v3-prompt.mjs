export const v3EpisodeFactsPrompt = ({ rawEpisode }) => `使用 $ka-episode-asset-analysis 分析下面这一集冻结剧本。严格读取该 Skill 的全部分类 reference，并只返回 output schema 要求的 JSON。

这不是旧候选资产表。先提取带原文 blockId 的原子剧本事实，再提取局部主体与实际视觉出现：
- subject 只代表本集对象，不能假定跨集身份；
- appearance 只记录对象实际出现在画面中，提及或对白不够；
- 仅由对白、档案或转述建立的身份主体可以没有 appearance；不要为了满足结构而伪造视觉出现；
- visualFactIds 只能引用 visual_state / visual_transition；
- formHint 只描述本集原文是否明确支持同形态、新制作形态或仍有歧义，不能依据猜测；
- processedBlockIds 与 unresolvedBlockIds 必须不重叠并完整覆盖本集全部 block。

<episode-json>
${JSON.stringify(rawEpisode)}
</episode-json>`;

export const v3IdentityPrompt = (packageInput, validationFailure = null) => `只依据下面已封账的跨集主体家族，完成身份实体的完整分区。不要使用旧案件包、旧桥接包或两两比较。

每个 allMemberSubjectIds 必须恰好出现在一个 partitions.memberSubjectIds 中。没有充分证据时仍建立单例分区，并将该主体列入 unresolvedSubjectIds；不能遗漏。cannotLinks 表示明确不同，relatedLinks 表示有关联但非同一实体。
localCandidateLinks 只是本地结构解析得到的候选路由（例如直接称呼后紧接同场动作），绝不是 same 结论；必须结合其中的原文证据和主体事实完成分区。
${validationFailure ? `上次回执未通过：${String(validationFailure.message ?? validationFailure).slice(0, 400)}` : ''}

<sealed-family-json>
${JSON.stringify(packageInput)}
</sealed-family-json>`;

export const v3RecallAuditPrompt = (packageInput, validationFailure = null) => `只依据下面一组没有确定性共同称呼的 singleton 家族，寻找应该进入同一个后续身份消歧家族的候选 family 组。

这一步只做候选路由，不决定 same。只有原文称呼、关系、身份、阶段或连续事件提供合理桥梁时才输出 candidateFamilyGroups；不确定就输出空数组。不要遗漏输入，也不要使用旧桥接包或旧案件包。
${validationFailure ? `上次回执未通过：${String(validationFailure.message ?? validationFailure).slice(0, 400)}` : ''}

<recall-audit-json>
${JSON.stringify(packageInput)}
</recall-audit-json>`;

export const v3VisualPrompt = (packageInput, validationFailure = null) => `只依据下面一个已确认实体的完整 appearance 时间线，完成视觉制作形态的完整分区。

每个 appearanceId 必须恰好属于一个 form。只有原文明确的、会改变独立制作参考图的整体年龄阶段、完整服装体系、稳定伪装/变身、解剖重构、主要结构变化或空间结构变化才拆形态；普通姿势、昼夜、轻微污损、手持物和镜头变化不拆。mustLinkAppearanceGroups 是确定性连续继承约束，组内 appearance 必须同形态。没有 visualFactIds 且没有明确转场/转变的重复出现，不得因“证据不足”单拆形态或产生人工确认；除此以外确实不能判定时才独立 form 并列入 unresolvedAppearanceIds。
${validationFailure ? `上次回执未通过：${String(validationFailure.message ?? validationFailure).slice(0, 400)}` : ''}

<entity-timeline-json>
${JSON.stringify(packageInput)}
</entity-timeline-json>`;
