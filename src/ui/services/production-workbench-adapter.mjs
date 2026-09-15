const operations = new Set(['generate', 'world', 'asset']);

export async function writeWorkbenchProduction(projectId, operation, payload, { fetchImpl = globalThis.fetch, operationId = crypto.randomUUID() } = {}) {
  if (!projectId || !operations.has(operation) || !payload?.expectedRevision) throw new Error('制作内容版本尚未准备完成，请刷新资料。');
  const body = { expectedRevision: payload.expectedRevision, operationId };
  if (operation === 'world') Object.assign(body, { genre: payload.genre, text: payload.text });
  if (operation === 'asset') Object.assign(body, { assetKey: payload.assetKey, text: payload.text });
  const url = `/api/projects/${encodeURIComponent(projectId)}/production-workbench/production/${operation}`;
  const request = {
    method: operation === 'generate' ? 'POST' : 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  };
  const parse = async (response) => {
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error?.message ?? '制作内容保存失败。'), { status: response.status });
    if (!result.data?.production?.revision) throw new Error('服务未返回最新制作内容版本，请刷新资料。');
    return result.data;
  };
  let response;
  try { response = await fetchImpl(url, request); }
  catch (cause) {
    const status = await reconcileProductionWrite(projectId, operationId, fetchImpl).catch(() => null);
    if (status?.completed) return parse(await fetchImpl(url, request));
    throw Object.assign(cause instanceof Error ? cause : new Error('保存结果尚未确认，请重试原操作。'),
      { outcomeUnknown: true, operationId });
  }
  if (!response.ok && response.status >= 500) {
    const status = await reconcileProductionWrite(projectId, operationId, fetchImpl).catch(() => null);
    if (status?.completed) return parse(await fetchImpl(url, request));
    const result = await response.json().catch(() => ({}));
    throw Object.assign(new Error(result.error?.message ?? '保存结果尚未确认，请重试原操作。'),
      { status: response.status, outcomeUnknown: true, operationId });
  }
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error?.message ?? '制作内容保存失败。'), { status: response.status });
  if (!result.data?.production?.revision) throw new Error('服务未返回最新制作内容版本，请刷新资料。');
  return result.data;
}

async function reconcileProductionWrite(projectId, operationId, fetchImpl) {
  const response = await fetchImpl(`/api/projects/${encodeURIComponent(projectId)}/production-workbench/production/operations/${encodeURIComponent(operationId)}`, { method: 'GET' });
  if (!response.ok) throw new Error('无法核对原保存操作。');
  const result = await response.json();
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
  const lock = result.data?.kind === 'lock' ? result.data.lock : result.data?.production?.lock;
  if (lock?.state !== 'published' || lock.operationId !== attempt.operationId || !lock.result?.workbookPath
    || !lock.result.formalAssetsSha256 || !lock.result.workbookSha256 || !Number.isInteger(lock.result.assetCount)) {
    throw new Error('本次锁定与资产表导出尚未确认完成，请保留当前资料并重试。');
  }
  return result.data;
}
