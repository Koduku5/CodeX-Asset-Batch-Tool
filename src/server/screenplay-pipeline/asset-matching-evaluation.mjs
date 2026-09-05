const proportion = (correct, total) => total ? correct / total : null;
const wilson = (correct, total) => {
  if (!total) return null;
  const p = correct / total;
  const z = 1.959963984540054;
  const denominator = 1 + z * z / total;
  const center = (p + z * z / (2 * total)) / denominator;
  const half = z * Math.sqrt(p * (1 - p) / total + z * z / (4 * total * total)) / denominator;
  return { lower: Math.max(0, center - half), upper: Math.min(1, center + half) };
};

// One labelled case per independent entity/visual decision, NOT one per appearance.
export const evaluateAssetMatching = (cases) => {
  if (!Array.isArray(cases) || new Set(cases.map((item) => item.caseId)).size !== cases.length) throw new TypeError('验收用例必须有不重复的 caseId');
  let reused = 0; let correctReuse = 0; let expectedReuse = 0; let found = 0; let correct = 0; let pending = 0;
  for (const item of cases) {
    if (typeof item.caseId !== 'string' || !item.caseId || typeof item.correct !== 'boolean'
      || typeof item.expectedReuse !== 'boolean' || typeof item.correctHistoricalCandidateFound !== 'boolean'
      || !['reuse', 'new', 'pending'].includes(item.decision)) throw new TypeError('验收用例缺少人工标注或判定');
    if (item.decision === 'pending') pending++;
    else if (item.correct) correct++;
    if (item.decision === 'reuse') { reused++; if (item.correct && item.expectedReuse) correctReuse++; }
    if (item.expectedReuse) { expectedReuse++; if (item.correctHistoricalCandidateFound) found++; }
  }
  return {
    sampleSize: cases.length,
    automaticReusePrecision: proportion(correctReuse, reused),
    automaticReusePrecisionInterval95: wilson(correctReuse, reused),
    automaticCompletionAccuracy: proportion(correct, cases.length),
    automaticCompletionAccuracyInterval95: wilson(correct, cases.length),
    historicalCandidateRecall: proportion(found, expectedReuse),
    reuseRecall: proportion(correctReuse, expectedReuse),
    pendingRate: proportion(pending, cases.length),
    thresholdsMet: cases.length > 0 && reused > 0 && correctReuse / reused >= 0.99 && correct / cases.length >= 0.90,
    note: '阈值通过不是总体精度保证；应按剧本、实体、困难类型分层，并报告样本量。'
  };
};
