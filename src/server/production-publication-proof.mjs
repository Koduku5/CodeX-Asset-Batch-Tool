import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  currentScreenplayStoragePaths,
  projectOwnerPath
} from '../../engine/scripts/lib/project-storage-layout.mjs';
import { readStableFileSnapshot } from '../../engine/scripts/lib/pipeline_runtime.mjs';
import { productionDigest, productionRoot } from './production-workbench-storage.mjs';

export class ProductionPublicationProofError extends Error {
  constructor(kind) {
    super(`核定生产发布证明无效：${kind}`);
    this.name = 'ProductionPublicationProofError';
    this.kind = kind;
  }
}

export async function inspectReviewedProductionProof({
  projectRoot,
  operationId,
  expectedResult,
  optional = false
}) {
  const receiptPath = join(
    productionRoot(projectRoot),
    'publications',
    productionDigest(operationId),
    'receipt.json'
  );
  let receipt;
  try {
    receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') {
      if (optional) return { receiptPath, result: null };
      throw new ProductionPublicationProofError('receipt');
    }
    throw error;
  }
  if (!receipt) {
    if (optional) return { receiptPath, result: null };
    throw new ProductionPublicationProofError('receipt');
  }
  const workbookPath = join(projectRoot, '输出', '剧本资产制表.xlsx');
  if (receipt.workbookPath !== workbookPath) {
    throw new ProductionPublicationProofError('workbook-path');
  }
  const storage = currentScreenplayStoragePaths(projectOwnerPath(projectRoot, 'screenplay'));
  const [formal, workbook, world, scope] = await Promise.all([
    storage.formalAssets,
    workbookPath,
    storage.worldOverview,
    storage.workbookScope
  ].map(readStableFileSnapshot));
  if (formal.sha256 !== receipt.formalAssetsSha256
    || workbook.sha256 !== receipt.workbookSha256
    || world.sha256 !== receipt.worldOverviewSha256
    || scope.sha256 !== receipt.scopeSha256) {
    throw new ProductionPublicationProofError('artifacts');
  }
  if (expectedResult !== undefined && (
    expectedResult?.formalAssetsSha256 !== receipt.formalAssetsSha256
    || expectedResult?.workbookSha256 !== receipt.workbookSha256
  )) {
    throw new ProductionPublicationProofError('result');
  }
  return {
    receiptPath,
    result: {
      workbookPath,
      assetCount: receipt.assetCount,
      formalAssetsSha256: receipt.formalAssetsSha256,
      workbookSha256: receipt.workbookSha256
    }
  };
}
