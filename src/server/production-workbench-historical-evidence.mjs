import { SeriesAssetLibrary } from './series-assets.mjs';
import { emptyImportance } from '../../engine/scripts/lib/asset-importance.mjs';
import { workbenchQuote } from './production-workbench-evidence.mjs';

// Only an explicit frozen relationship can request an archived visual's facts.
// Archive text and byte spans are checked independently of the current script.
export function createWorkbenchHistoricalEvidenceReader(workspaceRoot, frozen) {
  const library = workspaceRoot && frozen?.settings?.enabled ? new SeriesAssetLibrary(workspaceRoot) : null;
  const archives = new Map();
  return async (visual) => {
    const checked = [];
    let unavailable = false;
    for (const id of visual.evidenceIds ?? []) {
      const quote = frozen?.snapshot?.evidence?.[id];
      if (!library || !quote?.sourceFingerprint) { unavailable = true; continue; }
      try {
        if (!archives.has(quote.sourceFingerprint)) archives.set(quote.sourceFingerprint,
          library.readSource(frozen.settings.seriesId, quote.sourceFingerprint));
        const document = await archives.get(quote.sourceFingerprint);
        const verified = workbenchQuote(document, quote);
        if (verified) checked.push({ ...verified, location: `来源剧本 · ${verified.location}` });
        else unavailable = true;
      } catch (error) {
        if (!['ENOENT', 'SERIES_SOURCE_INVALID'].includes(error.code) && !(error instanceof SyntaxError)) throw error;
        unavailable = true;
      }
    }
    const evidence = [...new Map(checked.map((quote) => [
      `${quote.sourceFingerprint}:${quote.sourceSpan.startByte}:${quote.sourceSpan.endByte}`, quote
    ])).values()];
    return { occurrences: evidence, scriptEvidence: evidence, importanceEvidence: [], importance: emptyImportance(),
      evidenceUnavailableReason: unavailable ? '部分来源季原文或位置无法核验，仅显示已核验的来源片段。'
        : !evidence.length ? '来源造型未保存可核验的原文片段；本季出场依据请查看当前候选。' : null };
  };
}
