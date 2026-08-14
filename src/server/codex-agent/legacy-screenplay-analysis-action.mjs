import { resolveProjectScreenplayRoot } from '../project-storage/layout.mjs';
import { nextAnalysisEpisode, verifyEpisodeCommit } from './analysis-progress.mjs';
import { resultSchema } from './contracts.mjs';
import { parseFinalResult } from './result-validation.mjs';
import { verifySoftwarePipelineSkill } from './software-skill-integrity.mjs';
import { workerError } from './worker-errors.mjs';
import {
  analysisReceiptRetryProgress,
  promptForAnalysisEpisode,
  promptForAnalysisRetry
} from './worker-runtime.mjs';

// Protocol v1 is retained as a read-compatible migration path. New screenplay
// splits always write protocol v2 and therefore use the parallel candidate flow.
export async function runLegacyScreenplayAnalysisAction({
  projectRoot,
  pipelineSkill,
  progress: initialProgress,
  loadAnalysisProgress,
  createSdk,
  runThread,
  prepareAnalysisEpisode,
  commitAnalysisEpisode,
  signal,
  resetIdleTimer,
  emitProgress
}) {
  const screenplayRoot = await resolveProjectScreenplayRoot(projectRoot);
  let progress = initialProgress;
  const totalEpisodes = progress.discoveredEpisodes.length;
  let episode = nextAnalysisEpisode(progress);
  let processedCount = 0;
  let codex = null;
  while (episode !== null) {
    resetIdleTimer();
    emitProgress(`正在分析第 ${episode} 集（${progress.completedEpisodes.length + 1}/${totalEpisodes}）`);
    await prepareAnalysisEpisode({
      projectRoot,
      episode,
      resume: progress.currentEpisode === episode,
      signal,
      onActivity: resetIdleTimer,
      onProgress: emitProgress
    });
    codex ??= await createSdk();
    const basePrompt = promptForAnalysisEpisode(
      episode, pipelineSkill, projectRoot, screenplayRoot
    );
    let prompt = basePrompt;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const finalMessage = await runThread({
        codex,
        prompt,
        outputSchema: resultSchema('analyze-screenplay', episode),
        sandboxMode: 'read-only',
        strictAnalysis: true
      });
      try {
        const parsed = parseFinalResult(
          finalMessage, 'analyze-screenplay', projectRoot, episode
        );
        if (parsed.processedCount !== 1 || parsed.analysis?.episode !== episode) {
          throw workerError(
            'INVALID_AGENT_RESULT', `第 ${episode} 集回执必须且只能计入一集`
          );
        }
        await verifySoftwarePipelineSkill(pipelineSkill);
        await commitAnalysisEpisode({
          projectRoot,
          episode,
          analysis: parsed.analysis,
          signal,
          onActivity: resetIdleTimer,
          onProgress: emitProgress
        });
        break;
      } catch (error) {
        const retryProgress = analysisReceiptRetryProgress(error?.code, episode);
        if (!retryProgress || attempt === 2) throw error;
        prompt = promptForAnalysisRetry(basePrompt);
        emitProgress(retryProgress);
      }
    }
    const committed = await loadAnalysisProgress();
    verifyEpisodeCommit(progress, committed, episode);
    processedCount += 1;
    emitProgress(
      `第 ${episode} 集分析已完成并计入累计记录（${committed.completedEpisodes.length}/${totalEpisodes}）`
    );
    progress = committed;
    episode = nextAnalysisEpisode(progress);
  }
  return Object.freeze({
    completed: true,
    action: 'analyze-screenplay',
    summary: processedCount
      ? `已逐集完成并累计 ${processedCount} 集分析`
      : `全部 ${totalEpisodes} 集分析均已完成，无需重复处理`,
    processedCount,
    softwareSkill: null
  });
}
