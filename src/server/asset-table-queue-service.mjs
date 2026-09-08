export const MAX_ASSET_TABLE_WORKBOOK_BYTES = 50 * 1024 * 1024;

export class AssetTableQueueServiceError extends Error {
  constructor(code, message, { status = 400, details, cause } = {}) {
    super(message, { cause });
    this.name = 'AssetTableQueueServiceError';
    this.code = code;
    this.status = status;
    if (details !== undefined) this.details = details;
  }
}

// Tombstone for callers from older integrations. Historical queue data is read
// by image_queue_asset_source; this writer must never create a second source.
export const createAssetTableQueueService = () => Object.freeze({
  async buildFromWorkbook() {
    throw new AssetTableQueueServiceError(
      'ASSET_TABLE_QUEUE_RETIRED',
      '已取消临时资产表直建队列；请从监听页面导入外部资产表，再配置出图',
      { status: 410 }
    );
  }
});
