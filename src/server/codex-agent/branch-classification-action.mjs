import {
  classificationPagePrompt,
  classificationPageRetryPrompt
} from './classify-prompt-branches.mjs';
import {
  referenceAnalysisOutputSchema,
  referenceAnalysisPrompt
} from '../prompt-branch-classification/reference-analysis.mjs';
import { runAdaptivePool } from './adaptive-concurrency.mjs';
import { parseAgentJson } from './result-validation.mjs';
import {
  publicSkillsReceipt,
  verifySoftwareSkills
} from './software-skill-integrity.mjs';
import { classifyRuntimeError } from './worker-runtime.mjs';

export async function runBranchClassificationAction({
  projectRoot,
  softwareSkills,
  signal,
  createSession,
  createSdk,
  runThread,
  resetIdleTimer,
  emitProgress,
  emit,
  concurrency = 3
}) {
  let session = null;
  try {
    session = await createSession(projectRoot, {
      signal,
      onProgress: (message) => {
        resetIdleTimer();
        emitProgress(message);
      }
    });
    // The queue preparation may need to create and dispatch many independent
    // branch-classification pages. Publish the real page total immediately,
    // before the first Codex response returns, so both desktop surfaces can
    // render a determinate 0/N progress bar instead of an indeterminate wait.
    emitProgress(`提示词分支判断准备完成（${session.completedPageCount ?? 0}/${session.pages.length}）`);
    const pendingPages = session.pendingPages ?? session.pages;
    const pendingReferenceAnalyses = session.pendingReferenceAnalyses ?? [];
    let completedPages = session.completedPageCount ?? 0;
    let pageResults = [];
    let codex = null;
    if (pendingReferenceAnalyses.length) {
      codex = await createSdk();
      let completedGroups = 0;
      await runAdaptivePool(pendingReferenceAnalyses, async (group) => {
        resetIdleTimer();
        emitProgress(`正在分析提示词参考图（${completedGroups + 1}/${pendingReferenceAnalyses.length} 组）`);
        const finalMessage = await runThread({
          codex,
          prompt: referenceAnalysisPrompt(group),
          outputSchema: referenceAnalysisOutputSchema,
          sandboxMode: 'read-only',
          strictClassification: true,
          workingDirectory: projectRoot,
          localImagePaths: group.localImagePaths
        });
        const saved = await session.saveReferenceAnalysis(
          group,
          parseAgentJson(finalMessage, '提示词参考图视觉分析')
        );
        completedGroups += 1;
        emitProgress(`提示词参考图视觉分析已缓存（${completedGroups}/${pendingReferenceAnalyses.length} 组）`);
        return saved;
      }, { maxConcurrency: concurrency, signal });
    }
    if (pendingPages.length) {
      codex ??= await createSdk();
      pageResults = await runAdaptivePool(pendingPages, async (page) => {
        resetIdleTimer();
        emitProgress(`正在判断提示词分支（第 ${page.page}/${session.pages.length} 项）`);
        const referenceObservations = session.referenceObservationsForPage?.(page) ?? [];
        let validated;
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          const finalMessage = await runThread({
            codex,
            prompt: attempt === 1
              ? classificationPagePrompt(page, referenceObservations)
              : classificationPageRetryPrompt(page, referenceObservations),
            outputSchema: page.outputSchema,
            sandboxMode: 'read-only',
            strictClassification: true,
            workingDirectory: projectRoot
          });
          try {
            validated = session.validatePageResult(
              page,
              parseAgentJson(finalMessage, '提示词分支分类')
            );
            break;
          } catch (error) {
            if (error?.code !== 'INVALID_CLASSIFICATION_RESULT' || attempt === 2) throw error;
            resetIdleTimer();
            emitProgress(`提示词分支第 ${page.page} 项回执未通过精确合同，正在纠正重试（1/1）`);
          }
        }
        const saved = typeof session.savePageResult === 'function'
          ? await session.savePageResult(page, validated)
          : validated;
        completedPages += 1;
        emitProgress(`提示词分支判断已校验保存（${completedPages}/${session.pages.length}）`);
        return saved;
      }, {
        maxConcurrency: concurrency,
        signal,
        onConcurrencyChange: ({ concurrency: current, reason }) => emitProgress(
          reason === 'recovery'
            ? `提示词分支判断并发已恢复至 ${current} 路`
            : `提示词分支判断${reason === 'runtime-startup' ? '遇到 Codex 临时启动故障' : '触发限流'}，并发已降至 ${current} 路`
        ),
        onRetry: ({ item, attempt, reason }) => emitProgress(
          `提示词分支第 ${item.page} 项${reason === 'runtime-startup' ? '遇到 Codex 临时启动故障' : '触发限流'}，正在重试（${attempt}/3）`
        )
      });
    } else {
      emitProgress(session.pages.length
        ? `已从断点恢复全部 ${session.pages.length} 项提示词分支判断`
        : '当前没有适用的条件分支，正在生成逐项空选择');
    }
    await verifySoftwareSkills(softwareSkills);
    const committed = typeof session.savePageResult === 'function'
      ? await session.commit()
      : await session.commit(pageResults);
    const result = Object.freeze({
      completed: true,
      action: 'classify-prompt-branches',
      summary: committed.semanticPageCount
        ? `已完成 ${committed.processedCount} 项提示词分支判断并重建最终队列`
        : `已为 ${committed.processedCount} 个队列项写入空分支选择并重建最终队列`,
      processedCount: committed.processedCount,
      softwareSkill: publicSkillsReceipt(softwareSkills)
    });
    emit(`KA_AGENT_RESULT ${JSON.stringify(result)}`);
    return result;
  } catch (error) {
    await session?.rollback?.().catch((rollbackError) => {
      throw new AggregateError([error, rollbackError], '提示词分支分类失败且回滚失败');
    });
    throw classifyRuntimeError(error);
  }
}
