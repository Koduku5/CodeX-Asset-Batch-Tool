import { readEpisodeDirectoryPage, episodeDirectoryExchangeSchema, prefetchEpisodeDirectory, assembleEpisodeDirectoryInput } from './episode-directory-context.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';
import { quoteExchangeSchema, expandQuoteExchange, compactReviewQuotes, QUOTE_EXCHANGE_RULES } from './episode-quote-exchange.mjs';
import { directedCorrectionContext, applyDirectedCorrection } from './episode-directed-correction.mjs';
import { buildEpisodeSourceQuotes, sourceQuoteExchangeSchema, expandSourceQuoteExchange, SOURCE_QUOTE_RULES } from './episode-source-quotes.mjs';
import { DIRECTORY_INPUT_QUOTE_RULES } from './directory-input-quotes.mjs';
import { createDirectoryReferenceExchange } from './directory-reference-exchange.mjs';
import { assetOutputExchangeSchema, restoreAssetOutput, ASSET_OUTPUT_RULES } from './asset-output-exchange.mjs';

// Host owns dispatch; all results cross the same durable request interface.
export async function runHostEpisodeSession({ invocation, runTurn, reconcileTurn }) {
  const sourceQuotes = buildEpisodeSourceQuotes(invocation.episode);
  const directoryReferences = createDirectoryReferenceExchange(invocation.directory);
  const run = async ({ key, attempt, prompt, outputSchema, taskData }) => {
    const shortReferences = !key.endsWith(':repair') && (key.startsWith('props:')
      || (/^(?:people|scenes|creatures):/u.test(key) && /\/v16$/u.test(outputSchema.$id ?? '')));
    if (shortReferences) {
      taskData = { ...directoryReferences.encode(taskData), directoryReferenceRevision: directoryReferences.revision };
      prompt += directoryReferences.rules + '\n最终只输出紧凑单行 JSON，键值和数组之间不要格式化缩进或换行，不输出说明或代码围栏。字符串内部的原文空格和换行必须完整保留并按JSON正确转义，不能为单行格式改变任何资料。';
    }
    if (invocation.episode?.structure) prompt += '\n本集 episode.structure 是程序从原文语法恢复的只读结构线索，逐场含 location/time/interiorExterior、人物名单 cues。逐项结合完整原文核对，不得因正文没有重复名字或外观而无声漏掉。场次标题给出的场景必须提取或关联已有场景；场标题场景是必有项，不是场景数量上限；同一场次正文还可能呈现一个或多个其他场景，必须继续通读并提取或关联这些实际出现的空间，不能按“一场只对应一个场景”截断，也不能把只在对白中提到的地点算作实际出现场景。人物名单不能单独证明本人实际入画，结合正文判断。结构化部分不单独识别说话人或整理台词，不把结构线索当作跨集实体同一结论。场景名称沿用明确地点名，内景用主体名【内景】，外景用主体名；描述词保留在外观原文。同一设计跨现在与回忆可用 visualScope 数组分别保存各自范围，不为范围不同复制造型；不同外观描述仍分开其真正适用的视觉，不用数组把后期外观反填早期。';
    if (taskData.directoryQuotes) prompt += DIRECTORY_INPUT_QUOTE_RULES;
    const inputHash = jsonSha256({ prompt, outputSchema, taskData, runtimeConfig: invocation.runtimeConfig ?? null,
      transportRevision: invocation.transportRevision ?? null });
    const previous = invocation.session.requests?.[key];
    let request = { attempt, inputHash, status: 'prepared', threadId: null, turnId: null,
      purpose: key.endsWith(':repair') ? 'local_repair' : invocation.phase,
      preparedAt: new Date().toISOString(), inputBytes: Buffer.byteLength(JSON.stringify({ prompt, taskData })), usage: null,
      directoryInputBytes: Buffer.byteLength(JSON.stringify({ directory: taskData.directory ?? null, readPages: taskData.readPages ?? [],
        ...(taskData.directoryQuotes ? { directoryQuotes: taskData.directoryQuotes } : {}) })),
      runtimeConfig: invocation.runtimeConfig ?? null };
    if (previous && previous.attempt !== attempt) {
      const { history = [], response: _response, ...prior } = previous;
      request.history = [...history, prior];
    }
    const record = async patch => {
      request = { ...request, ...patch };
      await invocation.recordRequest(key, structuredClone(request));
    };
    const continuing = previous?.attempt === attempt;
    if (continuing && previous.inputHash !== inputHash) {
      const unknown = ['dispatched', 'running', 'outcome_unknown'].includes(previous.status);
      throw Object.assign(new Error('任务规则或输入已变化，不能恢复旧答卷'), { code: 'SCREENPLAY_RULES_CHANGED',
        ...(unknown ? { outcomeUnknown: true, threadId: previous.threadId, turnId: previous.turnId } : {}) });
    }
    if (continuing) request = structuredClone(previous);
    try {
      if (continuing && request.status === 'completed') return request.response;
      if (continuing && request.status === 'failed') throw Object.assign(new Error(request.error.message), request.error);
      let response;
      if (continuing && ['dispatched', 'running', 'outcome_unknown'].includes(request.status)) {
        response = await reconcileTurn({ threadId: request.threadId, turnId: request.turnId, outputSchema });
      } else {
        await invocation.authorizeDispatch();
        await record({ status: 'prepared' });
        response = await runTurn({ prompt, outputSchema, taskData, projectId: invocation.projectId,
          recordProgress: progress => record({ progress }),
          recordThreadIdentity: identity => record({ ...identity, status: 'prepared' }),
          recordDispatchIntent: async identity => { await invocation.authorizeDispatch(); const dispatchedAt = new Date().toISOString();
            await record({ ...identity, status: 'dispatched', dispatchedAt, queueMs: Date.parse(dispatchedAt) - Date.parse(request.preparedAt) }); },
          recordIdentity: async identity => { await invocation.recordInvocationIdentity(identity); await record({ ...identity, status: 'running' }); }
        });
      }
      if (response.toolCalls.length) throw Object.assign(new Error('提取与查漏只能提交结构化答卷'), {
        code: 'EPISODE_AGENT_TOOL_CALL_REJECTED', outcomeUnknown: false, threadId: response.threadId, turnId: response.turnId });
      if (shortReferences) response = { ...response, output: directoryReferences.decode(response.output) };
      await record({ ...response, status: 'completed', response, completedAt: new Date().toISOString() });
      return response;
    } catch (error) {
      if (['SCREENPLAY_RUN_PAUSED', 'SCREENPLAY_RUN_CANCELLED'].includes(error.code)) throw error;
      const unknown = error.outcomeUnknown === true;
      if (invocation.phase === 'directed' && error.code === 'SCREENPLAY_AGENT_TURN_TIMEOUT') {
        error.message = `定向修正 ${invocation.finding.id} 超过执行预算；原请求已进入终态核对，未自动重发`;
      }
      await record({ status: unknown ? 'outcome_unknown' : 'failed',
        ...(error.usage ? { usage: error.usage } : {}),
        error: { code: error.code ?? 'EPISODE_REQUEST_FAILED', message: error.message,
          outcomeUnknown: unknown, threadId: error.threadId ?? request.threadId, turnId: error.turnId ?? request.turnId } });
      throw Object.assign(error, request.error);
    }
  };
  if (invocation.phase === 'protagonists') {
    const response = await run({ key: invocation.requestKey ?? 'protagonists', attempt: invocation.reviewAttempt,
      prompt: invocation.prompt, outputSchema: invocation.outputSchema, taskData: invocation.taskData });
    return { results: [], protagonists: response.output,
      protagonistIdentity: { threadId: response.threadId, turnId: response.turnId } };
  }
  if (invocation.phase === 'directed') {
      const compact = /\/v(?:15|16)$/u.test(invocation.tasks[0].outputSchema?.$id ?? '');
    const response = await run({ key: 'directed:' + invocation.finding.id, attempt: invocation.reviewAttempt,
      prompt: invocation.tasks[0].prompt + '\n仅处理给定 finding 和 targets。只能返回允许路径的 patches，不重写其他资料。以 /- 结尾的追加路径可重复使用，每次 value 为一个独立对象，最多20个；数组顺序就是追加顺序。其他路径不能重复。先核实 finding 是否成立；若按本组规则及明确原文能证明是误报，可返回 resolved、空 patches 并说明原文和规则依据。确实缺少判断或修正依据才返回 needs_review 和空 patches，保留具体原因与原文。',
      outputSchema: compact ? quoteExchangeSchema(invocation.outputSchema) : invocation.outputSchema,
      taskData: { episode: invocation.episode, finding: invocation.finding, targets: invocation.targets,
        ...(compact ? { exchangeRules: QUOTE_EXCHANGE_RULES } : {}) } });
    return { results: [], directed: compact ? expandQuoteExchange(response.output, invocation.outputSchema) : response.output,
      directedIdentity: { threadId: response.threadId, turnId: response.turnId } };
  }
  if (invocation.phase === 'review') {
    const outputSchema = structuredClone(invocation.outputSchema);
    if (outputSchema.properties.findings.items.properties.correction) {
      outputSchema.properties.findings.items.required.push('correction');
    }
    const response = await run({ key: 'review', attempt: invocation.reviewAttempt,
      prompt: invocation.prompt + '\nresults 中 {quoteRef:N} 引用输入 quotePool[N] 的完整原文。它仅压缩重复传输，字段位置、实体和视觉索引不变；findings.paths 仍指向展开后的原答卷，不能指向 quotePool 或 quoteRef。输出 evidence 仍用逐字 sceneIndex/text。',
      outputSchema, taskData: { episode: invocation.episode, directory: { revision: invocation.directory?.revision ?? null }, ...compactReviewQuotes(invocation.retainedResults) } });
    return { results: [], review: response.output,
      reviewIdentity: { threadId: response.threadId, turnId: response.turnId }, parentError: null };
  }
  const settled = await Promise.allSettled(invocation.tasks.filter(task => task.execute).map(async task => {
    let response;
    try {
      if (task.repair) {
        const finding = { id: `${task.category}-validation`, paths: task.repair.paths, message: task.repair.message };
        const context = directedCorrectionContext(finding, task.repair.output, task.outputSchema);
        const formPaths = [...new Set(finding.paths.map(path => path.slice(0, path.lastIndexOf('/'))))];
        const forms = formPaths.map(path => ({ path, value: path.slice(1).split('/').reduce((value, key) => value[key], task.repair.output),
          entityName: task.repair.output.entities[Number(path.split('/')[2])].name }));
        let repairDirectory = {};
        if (task.repair.kind === 'association') {
          const affected = [...new Set(finding.paths.map(path => Number(path.split('/')[2])))].map(index => task.repair.output.entities[index]);
          const ids = new Set(affected.flatMap(entity => [entity.existingEntityId,
            ...entity.visualForms.map(form => invocation.directory?.visuals.find(v => v.visualId === form.existingVisualId)?.entityId)])
            .filter(id => invocation.directory?.entities.some(entity => entity.entityId === id && !entity.redirectTo)));
          const pages = [...ids].map(id => readEpisodeDirectoryPage(invocation.directory, { entityIds: [id] }));
          pages.push(...prefetchEpisodeDirectory(invocation.directory, { text: affected.map(entity => entity.name).join('\n') }, task.category));
          repairDirectory = assembleEpisodeDirectoryInput(readEpisodeDirectoryPage(invocation.directory, { category: task.category }), pages);
          if (Buffer.byteLength(JSON.stringify(repairDirectory)) > 192 * 1024) throw Object.assign(new Error('关联修复目录超出预算，保留原答卷等待处理'), { code: 'EPISODE_DIRECTORY_CAPACITY' });
        }
        const raw = await run({ key: task.category + ':repair', attempt: task.attempt,
          prompt: task.prompt + '\n这是程序校验触发的局部修复。完整原答卷已保存，不得重写整集、其他主体或其他造型。只返回允许路径的字段补丁，一次处理列出的全部问题。依据本集完整原文和受影响造型判断引用归属，不能为了通过校验把所有范围引用直接塞进出场记录。无法确定时返回 needs_review，保留原因。输入中的 {quoteRef:N} 引用输入 quotePool[N]；输出使用自己的 quotePool。' + SOURCE_QUOTE_RULES,
          outputSchema: sourceQuoteExchangeSchema(context.outputSchema, sourceQuotes),
          taskData: { episode: invocation.episode, finding, sourceIdentity: task.repair.sourceIdentity, ...repairDirectory,
            sourceQuotes, exchangeRules: SOURCE_QUOTE_RULES,
            ...compactReviewQuotes({ targets: context.targets, forms }) } });
        let correction;
        try { correction = expandSourceQuoteExchange(raw.output, context.outputSchema, sourceQuotes); }
        catch (error) { throw Object.assign(error, { threadId: raw.threadId, turnId: raw.turnId }); }
        if (correction.status !== 'resolved') throw Object.assign(new Error(correction.reason), {
          code: 'EPISODE_LOCAL_REPAIR_NEEDS_REVIEW', threadId: raw.threadId, turnId: raw.turnId });
        response = { category: task.category, ...raw,
          output: applyDirectedCorrection(task.repair.output, task.outputSchema, finding, correction),
          repairReceipt: { sourceIdentity: task.repair.sourceIdentity, paths: finding.paths, correction } };
      } else {
      // The index is category-scoped. Cross-category assets are handled by
      // their own lane and only add input tokens to this extraction.
      let page = readEpisodeDirectoryPage(invocation.directory, { category: task.category });
      const pages = prefetchEpisodeDirectory(invocation.directory, invocation.episode, task.category);
      const canonicalExchangeSchema = episodeDirectoryExchangeSchema(task.outputSchema);
      const compact = /\/v(?:15|16)$/u.test(task.outputSchema.$id ?? '');
      const assetTemplate = ['people', 'scenes', 'props', 'creatures'].includes(task.category) && /\/v16$/u.test(task.outputSchema.$id ?? '');
      const answerSchema = assetTemplate ? assetOutputExchangeSchema(canonicalExchangeSchema) : canonicalExchangeSchema;
      const exchangeSchema = compact ? sourceQuoteExchangeSchema(answerSchema, sourceQuotes) : answerSchema;
      for (let query = 0; query <= 16; query += 1) {
        const directoryInput = assembleEpisodeDirectoryInput(page, pages);
        const rawResult = await run({ key: task.category + ':' + query, attempt: task.attempt,
          prompt: task.prompt + '\n提取时用 existingEntityId/existingVisualId 关联目录。新对象/新视觉用 null。同名或目录未命中不证明同一或不同。当前 directory 是本资产分类的索引与详情，不包含其他分类；index_page 只含名称、别名、分类、视觉标签和事实数量，不能把缺少事实正文当成不存在。目录已列出的同义身份/关系必须读取对应 requested_entities 详情后引用 existingFactId，并沿用其规范 statement/relation/qualification，只新增本次 evidence；不能把管事/管家等同义说法重复建事实。限定发生变化则保留不同事实。目录分页标记未读范围；需要后续索引页或某实体详情时，填写 directoryRequest（cursor/entityIds），其余实体数组为空。entityIds 只请求本集正文、场景标题、人物名单或有效别名明确命中的候选；不要为了浏览库存请求本集没有提到的普通物件、旧面板或无关关系目标。若当前页 truncated=true 或 nextCursor 仍有值，首屏未命中绝不能直接新建同名人物、默认造型或关系目标；先用 directoryRequest.cursor 读取剩余索引，只有本分类索引已读完且详情核对仍无同一对象时，才可提交 existingEntityId/existingVisualId=null。最终答卷 directoryRequest=null。readPages 已含按原文名称预取的详情，不必重复请求；名称命中只用于检索，不能自动证明实体同一。occurrenceFacts 保留所有真实出场，外观晚补只限制 visualScope.appliesTo，不能删除此前出场或单因描述先后制造未知造型。保留本次资产分类各自资料职责，不因目录检索削减原文覆盖。',
          outputSchema: exchangeSchema,
          taskData: { episode: invocation.episode, ...directoryInput,
            ...(compact ? { sourceQuotes } : {}),
            revisionRules: '通常 revision=null。明确揭名可设置 canonicalName；有原文证明同一实体才填 mergeEntityIds；反证拆分用 moveCandidateIds 将明确候选移到本实体。所有修订必须给 evidence，原始资料保留。同义身份/关系可用已读取 existingFactId，保留自称、曾任、假扮、否定、任职时期和关系方向；不得跨字段或凭同名共现归一。已有关系目标用 existingTargetEntityId，本集新目标用 targetEntityIndex，两者互斥。',
            visualRules: '每个造型的 visualScope.appliesTo 用本集具体出场连续原文限定位置，可不连续、可同场前后分段；basis 分别标明观察、明确变化、晚补描写、回忆或不确定。首次观察不证明早期存在或不存在，后出现特征不得反填。不同设计建立不同视觉；A→B→A 可复用A。湿发、血迹等放 temporaryStates 和对应原文，不混入 visualDescription/evidence。造型描述仅投影适用的逐字视觉原文，可为空，不推断制作。共句须截取属于本对象的片段。',
            instruction: (task.instruction ?? '') + (compact ? SOURCE_QUOTE_RULES : '') + (assetTemplate ? ASSET_OUTPUT_RULES
              + '\n外观字符串可以截取纯外观片段，但 evidence/quotePool 的原文必须在所属场次唯一可定位；重复出现的短名称不能单独作证据，应使用带必要上下文的原文编号。外观仅取该对象的外观片段，不能为了复用证据而把完整动作句、其他对象或无关内容放进外观。' : '') } });
        let result = rawResult;
        if (compact) {
          try {
            const expanded = expandSourceQuoteExchange(rawResult.output, answerSchema, sourceQuotes);
            result = { ...rawResult, output: assetTemplate ? restoreAssetOutput(expanded) : expanded };
          }
          catch (error) { throw Object.assign(error, { threadId: rawResult.threadId, turnId: rawResult.turnId, outcomeUnknown: false }); }
        }
        if (!Object.hasOwn(result.output, 'directoryRequest')) throw Object.assign(new Error('目录查询答卷缺少明确的最终/查询状态'), {
          code: 'EPISODE_AGENT_OUTPUT_INVALID', threadId: result.threadId, turnId: result.turnId });
        if (result.output.directoryRequest === null) {
          const { directoryRequest: _request, ...output } = result.output;
          response = { category: task.category, ...result, output };
          break;
        }
        if (query === 16) throw Object.assign(new Error('目录查询次数达到本次上限，保留任务等待恢复'), { code: 'EPISODE_DIRECTORY_CAPACITY' });
        pages.push(page);
        const requested = result.output.directoryRequest;
        if (requested.cursor !== null && requested.entityIds.length) {
          pages.push(readEpisodeDirectoryPage(invocation.directory, { entityIds: requested.entityIds, category: task.category }));
          page = readEpisodeDirectoryPage(invocation.directory, { cursor: requested.cursor, category: task.category });
        } else page = readEpisodeDirectoryPage(invocation.directory, { ...requested, category: task.category });
        if (Buffer.byteLength(JSON.stringify(assembleEpisodeDirectoryInput(page, pages))) > 192 * 1024) throw Object.assign(new Error('本任务目录输入达到预算，保留未读范围'), { code: 'EPISODE_DIRECTORY_CAPACITY' });
      }
      }
    } catch (error) {
      if (error.outcomeUnknown || ['SCREENPLAY_RUN_PAUSED', 'SCREENPLAY_RUN_CANCELLED'].includes(error.code)) throw error;
      response = { category: task.category, threadId: error.threadId, turnId: error.turnId,
        error: { code: error.code, message: error.message }, toolCalls: [] };
    }
    if (response.threadId && response.turnId) await invocation.onChildResult(response);
    return response;
  }));
  const failure = settled.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  return { results: settled.map(result => result.value), parentError: null };
}
