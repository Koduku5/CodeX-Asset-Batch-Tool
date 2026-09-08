const operations = new Set(['generate', 'world', 'asset']);

export async function writeWorkbenchProduction(projectId, operation, payload, { fetchImpl = globalThis.fetch, operationId = crypto.randomUUID() } = {}) {
  if (!projectId || !operations.has(operation) || !payload?.expectedRevision) throw new Error('制作内容版本尚未准备完成，请刷新资料。');
  const body = { expectedRevision: payload.expectedRevision, operationId };
  if (operation === 'world') Object.assign(body, { genre: payload.genre, text: payload.text });
  if (operation === 'asset') Object.assign(body, { assetKey: payload.assetKey, text: payload.text });
  const response = await fetchImpl(`/api/projects/${encodeURIComponent(projectId)}/production-workbench/production/${operation}`, {
    method: operation === 'generate' ? 'POST' : 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error?.message ?? '制作内容保存失败。'), { status: response.status });
  if (!result.data?.production) throw new Error('服务未返回最新制作内容，请刷新资料。');
  return result.data;
}

export async function lockWorkbenchProduction(projectId, attempt, { fetchImpl = globalThis.fetch } = {}) {
  if (!projectId || !attempt?.expectedRevision || !attempt?.operationId) throw new Error('锁定资料尚未准备完成，请刷新资料。');
  const response = await fetchImpl(`/api/projects/${encodeURIComponent(projectId)}/production-workbench/production/lock`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedRevision: attempt.expectedRevision, operationId: attempt.operationId }),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error?.message ?? '锁定或导出失败，请重试。'), { status: response.status });
  const lock = result.data?.production?.lock;
  if (lock?.state !== 'published' || lock.operationId !== attempt.operationId || !lock.result?.workbookPath
    || !lock.result.formalAssetsSha256 || !lock.result.workbookSha256 || !Number.isInteger(lock.result.assetCount)) {
    throw new Error('本次锁定与资产表导出尚未确认完成，请保留当前资料并重试。');
  }
  return result.data;
}
