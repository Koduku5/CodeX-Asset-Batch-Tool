import { hasExactKeys } from '../pipeline_runtime.mjs';

export const assertWorkbookWorldOverview = (overview) => {
  if (
    !(
      hasExactKeys(overview, [
        "version", "content", "factsFingerprint", "coverageFingerprint", "finalizedAt",
      ]) || hasExactKeys(overview, [
        "version", "genre", "content", "factsFingerprint", "coverageFingerprint", "finalizedAt",
      ])
    ) ||
    ![2, 3].includes(overview.version) ||
    typeof overview.content !== "string" ||
    !overview.content.trim() ||
    (overview.version === 3 && (typeof overview.genre !== "string" || !overview.genre.trim())) ||
    !/^[a-f0-9]{64}$/i.test(overview.factsFingerprint ?? "") ||
    !/^[a-f0-9]{64}$/i.test(overview.coverageFingerprint ?? "") ||
    typeof overview.finalizedAt !== "string" ||
    !/(?:Z|[+-]\d{2}:\d{2})$/i.test(overview.finalizedAt) ||
    !Number.isFinite(Date.parse(overview.finalizedAt))
  ) {
    throw new Error("世界观总览无效或尚未完成，请先运行 finalize_world_overview.py");
  }

};
