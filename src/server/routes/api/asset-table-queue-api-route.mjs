// Keep a clear response for old clients without accepting a second production source.
export const handleAssetTableQueueApiRoute = async ({ request, pathname, context }) => {
  if (!/^\/api\/projects\/([^/]+)\/asset-table-queue$/u.test(pathname)) return false;
  context.requireMethod(request, 'PUT');
  throw new context.HttpError(
    410,
    'ASSET_TABLE_QUEUE_RETIRED',
    '已取消临时资产表直建队列；请从监听页面导入外部资产表，或锁定核对后的出图队列，再配置出图'
  );
};
