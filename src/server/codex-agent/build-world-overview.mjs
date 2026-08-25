import { resultSchema } from './contracts.mjs';
import { parseFinalResult } from './result-validation.mjs';
import { verifySoftwareSkills } from './software-skill-integrity.mjs';
import { worldOverviewQualityRetryPrompt } from './world-overview-prompt.mjs';
import { workerError } from './worker-errors.mjs';

export const EMPTY_WORLD_OVERVIEW_CONTENT = '未识别到可跨场景持续成立的全局世界观约束；各资产仅保留其自身明确设定，并在缺失处采用不引入新世界规则的最小视觉补全。';
export const EMPTY_WORLD_OVERVIEW = Object.freeze({
  genre: '未能仅据稳定剧本事实判定题材',
  content: EMPTY_WORLD_OVERVIEW_CONTENT
});

export const validateWorldOverviewPage = (page, expectedOffset) => {
  const empty = page?.total === 0 && page?.offset === 0
    && page?.nextOffset === null && Array.isArray(page?.records) && page.records.length === 0;
  if (!page || typeof page !== 'object' || Array.isArray(page)
    || !Number.isInteger(page.total) || page.total < 0 || page.offset !== expectedOffset
    || (page.nextOffset !== null
      && (!Number.isInteger(page.nextOffset) || page.nextOffset <= expectedOffset || page.nextOffset > page.total))
    || typeof page.factsFingerprint !== 'string' || !/^[a-f0-9]{64}$/u.test(page.factsFingerprint)
    || !Array.isArray(page.records) || page.records.length > 40
    || (page.records.length === 0 && !empty)) {
    throw workerError('WORLD_OVERVIEW_PIPELINE_FAILED', '固定世界观分页回执结构无效');
  }
  if (page.offset + page.records.length !== (page.nextOffset ?? page.total)) {
    throw workerError('WORLD_OVERVIEW_PIPELINE_FAILED', '世界观分页覆盖范围不连续');
  }
  return empty;
};

export const isWorldOverviewQualityRejection = (error) => (
  error?.code === 'WORLD_OVERVIEW_PIPELINE_FAILED'
  && /世界观总览质量不合格/u.test(String(error?.message ?? ''))
);

export const commitWorldOverviewWithQualityRetry = async ({
  projectRoot, softwareSkills, draft, codex, createSdk, runThread, commitWorldOverview,
  signal, onActivity, onProgress
}) => {
  let candidate = draft;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      await verifySoftwareSkills(softwareSkills);
      await commitWorldOverview({ projectRoot, overview: candidate, signal, onActivity, onProgress });
      return candidate;
    } catch (error) {
      if (!isWorldOverviewQualityRejection(error) || attempt === 2) throw error;
      onProgress('世界观总览未通过正式质量校验，正在自动修订（2/2）');
      codex ??= await createSdk();
      const finalMessage = await runThread({
        codex,
        prompt: worldOverviewQualityRetryPrompt({
          rejectedDraft: candidate
        }),
        outputSchema: resultSchema('build-world-overview'),
        sandboxMode: 'read-only',
        strictWorldOverview: true,
        workingDirectory: softwareSkills.skillsRoot,
        strictSkillReadPath: softwareSkills.worldOverviewSkillPath,
        strictSkillLabel: '世界观总览汇总',
        strictSkillErrorPrefix: 'WORLD_OVERVIEW_SKILL'
      });
      const parsed = parseFinalResult(finalMessage, 'build-world-overview', projectRoot);
      if (parsed.processedCount !== 1 || !parsed.worldOverview) {
        throw workerError('INVALID_AGENT_RESULT', '世界观总览修订回执必须且只能计入一项');
      }
      candidate = parsed.worldOverview;
    }
  }
  throw workerError('WORLD_OVERVIEW_PIPELINE_FAILED', '世界观总览正式提交未完成');
};
