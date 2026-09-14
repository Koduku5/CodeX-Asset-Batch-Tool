import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { SeriesAssetLibrary } from '../src/server/series-assets.mjs';
import { handleSeriesAssetsApiRoute } from '../src/server/routes/api/series-assets-api-routes.mjs';
import { HttpError, requireMethod, serviceHttpError } from '../src/server/server-http.mjs';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

const response = () => {
  const result = { status: null, headers: {}, bytes: Buffer.alloc(0) };
  return {
    result,
    writeHead(status, headers) { result.status = status; result.headers = headers; },
    end(body = '') { result.bytes = Buffer.isBuffer(body) ? body : Buffer.from(String(body)); }
  };
};

test('series image media supports GET and bodyless HEAD while rejecting writes and another project', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-series-media-route-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const library = new SeriesAssetLibrary(root);
  const series = await library.create('媒体路由测试');
  const digest = createHash('sha256').update(PNG).digest('hex');
  const imageId = `image-${digest}`;
  const seriesRoot = await library.path(series.seriesId);
  const document = await library.read(series.seriesId);
  document.visuals = [{ images: [{ imageId, sha256: digest, styleId: 'anime' }] }];
  await mkdir(join(seriesRoot, 'images'), { recursive: true });
  await writeFile(join(seriesRoot, 'images', `${digest}.png`), PNG);
  await writeFile(join(seriesRoot, 'library.json'), JSON.stringify(document));

  const project = {
    projectId: 'project-a',
    seriesAssets: { enabled: true, seriesId: series.seriesId, seasonNumber: 1 }
  };
  const services = {
    ensureReady: async () => {},
    softwareWorkspace: {
      workspaceRoot: root,
      getProject: async (projectId) => projectId === project.projectId
        ? project
        : { projectId, seriesAssets: { enabled: false, seriesId: null, seasonNumber: null } }
    }
  };
  const context = { HttpError, requireMethod, serviceHttpError };
  const route = `/api/projects/${project.projectId}/series-assets/images/${imageId}/content`;

  const getResponse = response();
  assert.equal(await handleSeriesAssetsApiRoute({
    request: { method: 'GET', headers: {} }, response: getResponse, pathname: route,
    services, context, withProjectIdle: async (_projectId, operation) => operation()
  }), true);
  assert.equal(getResponse.result.status, 200);
  assert.deepEqual(getResponse.result.bytes, PNG);

  const headResponse = response();
  await handleSeriesAssetsApiRoute({
    request: { method: 'HEAD', headers: {} }, response: headResponse, pathname: route,
    services, context, withProjectIdle: async (_projectId, operation) => operation()
  });
  assert.equal(headResponse.result.status, 200);
  assert.equal(headResponse.result.headers['content-length'], PNG.length);
  assert.equal(headResponse.result.bytes.length, 0);

  await assert.rejects(handleSeriesAssetsApiRoute({
    request: { method: 'POST', headers: {} }, response: response(), pathname: route,
    services, context, withProjectIdle: async (_projectId, operation) => operation()
  }), (error) => error.code === 'METHOD_NOT_ALLOWED');
  await assert.rejects(handleSeriesAssetsApiRoute({
    request: { method: 'GET', headers: {} }, response: response(),
    pathname: route.replace('/project-a/', '/project-b/'), services, context,
    withProjectIdle: async (_projectId, operation) => operation()
  }), (error) => error.code === 'SERIES_DISABLED');
});
