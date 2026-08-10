import { readStableFileSnapshot } from '../../../engine/scripts/lib/pipeline_runtime.mjs';
import { parseWorkbookScopeReceipt } from '../../../engine/scripts/lib/workbook/scope-receipt.mjs';

export function createWorkbookSummaryReader(workbookPath) {
  let snapshotCache = null;

  return async function readWorkbookSummary({ workbookSource, receiptSource, receiptValue, warnings }) {
    let receipt = null;
    if (receiptSource.state === 'present') {
      try {
        receipt = parseWorkbookScopeReceipt(receiptValue);
      } catch {
        warnings.push('WORKBOOK_RECEIPT_INVALID');
      }
    }

    let snapshot = null;
    if (workbookSource.state === 'present') {
      if (snapshotCache
        && snapshotCache.mtimeMs === workbookSource.mtimeMs
        && snapshotCache.size === workbookSource.size) {
        snapshot = snapshotCache;
      } else {
        try {
          const candidate = await readStableFileSnapshot(workbookPath);
          if (!candidate.exists
            || candidate.mtimeMs !== workbookSource.mtimeMs
            || candidate.size !== workbookSource.size) {
            warnings.push('WORKBOOK_UNVERIFIABLE');
          } else {
            snapshot = candidate;
            snapshotCache = candidate;
          }
        } catch {
          warnings.push('WORKBOOK_UNVERIFIABLE');
        }
      }
    }

    let ready = false;
    if (workbookSource.state === 'present') {
      if (!receipt) {
        if (receiptSource.state === 'missing') warnings.push('WORKBOOK_RECEIPT_MISSING');
        else if (receiptSource.state !== 'present') warnings.push('WORKBOOK_RECEIPT_UNAVAILABLE');
      } else if (receipt.mode !== 'full') {
        warnings.push('WORKBOOK_RECEIPT_SCOPED');
      } else if (!snapshot?.exists || receipt.workbookSha256 !== snapshot.sha256) {
        warnings.push('WORKBOOK_RECEIPT_SHA_MISMATCH');
      } else {
        ready = true;
      }
    }
    return { ready };
  };
}
