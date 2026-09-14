import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  BROWSER_CAPABILITY_HEADER,
  createBrowserSessionSecurity,
  validateBrowserSessionRequest
} from '../src/server/browser-session-security.mjs';
import { createApplicationServer } from '../src/server/server.mjs';

const TOKEN = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const fakeRequest = (headers = {}, localPort = 4173) => ({ headers, socket: { localPort } });

const request = (port, requestPath, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
  const outgoing = httpRequest({ host: '127.0.0.1', port, path: requestPath, headers, method }, (incoming) => {
    const chunks = [];
    incoming.on('data', (chunk) => chunks.push(chunk));
    incoming.on('end', () => resolve({
      status: incoming.statusCode,
      headers: incoming.headers,
      text: Buffer.concat(chunks).toString('utf8')
    }));
  });
  outgoing.on('error', reject);
  outgoing.end();
});

test('browser security is opt-in and validates configuration before use', () => {
  assert.deepEqual(createBrowserSessionSecurity(), { enabled: false });
  assert.deepEqual(
    createBrowserSessionSecurity({ desktopMode: true, browserMode: true, browserCapabilityToken: 'short' }),
    { enabled: false }
  );
  assert.throws(
    () => createBrowserSessionSecurity({ browserMode: true, browserCapabilityToken: 'short' }),
    /32/u
  );
  assert.throws(
    () => createBrowserSessionSecurity({
      browserMode: true,
      browserCapabilityToken: TOKEN,
      browserAllowedOrigin: 'http://localhost:4173'
    }),
    /127\.0\.0\.1/u
  );
});

test('browser security requires exact host, source origin, and capability for APIs', () => {
  const security = createBrowserSessionSecurity({
    browserMode: true,
    browserCapabilityToken: TOKEN,
    browserAllowedOrigin: 'http://127.0.0.1:4173'
  });
  assert.throws(
    () => validateBrowserSessionRequest(
      fakeRequest({ host: 'evil.invalid', origin: 'http://127.0.0.1:4173' }, 4174),
      '/api/projects',
      security
    ),
    (error) => error.code === 'INVALID_BROWSER_HOST'
  );
  assert.throws(
    () => validateBrowserSessionRequest(fakeRequest({ host: '127.0.0.1:4174' }, 4174), '/api/projects', security),
    (error) => error.code === 'BROWSER_ORIGIN_REQUIRED'
  );
  assert.throws(
    () => validateBrowserSessionRequest(fakeRequest({
      host: '127.0.0.1:4174',
      origin: 'http://evil.invalid',
      [BROWSER_CAPABILITY_HEADER]: TOKEN
    }, 4174), '/api/projects', security),
    (error) => error.code === 'INVALID_BROWSER_ORIGIN'
  );
  assert.throws(
    () => validateBrowserSessionRequest(fakeRequest({
      host: '127.0.0.1:4174',
      origin: 'http://127.0.0.1:4173'
    }, 4174), '/api/projects', security),
    (error) => error.code === 'BROWSER_TOKEN_REQUIRED'
  );
  assert.doesNotThrow(() => validateBrowserSessionRequest(fakeRequest({
    host: '127.0.0.1:4174',
    origin: 'http://127.0.0.1:4173',
    [BROWSER_CAPABILITY_HEADER]: TOKEN
  }, 4174), '/api/projects', security));
  assert.doesNotThrow(() => validateBrowserSessionRequest({
    ...fakeRequest({
      host: '127.0.0.1:4174',
      referer: 'http://127.0.0.1:4173/gallery'
    }, 4174),
    method: 'GET',
    url: `/api/projects/project-1/gallery/img-${'a'.repeat(64)}/content?_ka_browser_token=${TOKEN}`
  }, `/api/projects/project-1/gallery/img-${'a'.repeat(64)}/content`, security));
  assert.throws(() => validateBrowserSessionRequest({
    ...fakeRequest({
      host: '127.0.0.1:4174',
      referer: 'http://127.0.0.1:4173/gallery'
    }, 4174),
    method: 'POST',
    url: `/api/projects/project-1/gallery/img-${'a'.repeat(64)}/content?_ka_browser_token=${TOKEN}`
  }, `/api/projects/project-1/gallery/img-${'a'.repeat(64)}/content`, security), (error) => error.code === 'BROWSER_TOKEN_REQUIRED');
  assert.throws(() => validateBrowserSessionRequest(fakeRequest({
    host: '127.0.0.1:4174',
    referer: 'http://127.0.0.1:4173/gallery',
    cookie: `unrelated=${TOKEN}`
  }, 4174), '/api/projects', security), (error) => error.code === 'BROWSER_TOKEN_REQUIRED');
});

test('browser resource capabilities are limited to exact read-only media paths', () => {
  const security = createBrowserSessionSecurity({
    browserMode: true,
    browserCapabilityToken: TOKEN,
    browserAllowedOrigin: 'http://127.0.0.1:4173'
  });
  const resources = [
    `/api/projects/project-1/gallery/img-${'e'.repeat(64)}/thumbnail`,
    `/api/projects/project-1/gallery/img-${'f'.repeat(64)}/preview`,
    `/api/projects/project-1/gallery/img-${'1'.repeat(64)}/content`,
    `/api/projects/project-1/series-assets/images/image-${'a'.repeat(64)}/content`,
    `/api/projects/project-1/gallery/trash/gallery-delete-${'b'.repeat(32)}/img-${'c'.repeat(64)}/content`,
    `/api/projects/project-1/gallery/revision-references/img-${'d'.repeat(64)}/content`
  ];
  const securedRequest = (resource, method = 'GET', token = TOKEN, referer = 'http://127.0.0.1:4173/gallery') => ({
    ...fakeRequest({ host: '127.0.0.1:4174', referer }, 4174),
    method,
    url: `${resource}?_ka_browser_token=${token}`
  });
  for (const resource of resources) {
    assert.doesNotThrow(() => validateBrowserSessionRequest(
      securedRequest(resource), resource, security
    ));
    assert.doesNotThrow(() => validateBrowserSessionRequest(
      securedRequest(resource, 'HEAD'), resource, security
    ));
    assert.throws(() => validateBrowserSessionRequest(
      securedRequest(resource, 'POST'), resource, security
    ), (error) => error.code === 'BROWSER_TOKEN_REQUIRED');
    assert.throws(() => validateBrowserSessionRequest(
      securedRequest(resource, 'GET', 'x'.repeat(64)), resource, security
    ), (error) => error.code === 'BROWSER_TOKEN_REQUIRED');
    assert.throws(() => validateBrowserSessionRequest({
      ...securedRequest(resource), url: resource
    }, resource, security), (error) => error.code === 'BROWSER_TOKEN_REQUIRED');
    assert.throws(() => validateBrowserSessionRequest(
      securedRequest(resource, 'GET', TOKEN, 'http://127.0.0.1:4999/gallery'), resource, security
    ), (error) => error.code === 'INVALID_BROWSER_ORIGIN');
  }
  const crossedProjectPath = resources[0].replace('/project-1/', '/project-1%2Fproject-2/');
  assert.throws(() => validateBrowserSessionRequest(
    securedRequest(crossedProjectPath), crossedProjectPath, security
  ), (error) => error.code === 'BROWSER_TOKEN_REQUIRED');
});

test('application server preserves default compatibility and protects explicit browser mode', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-browser-session-'));
  const staticDirectory = path.join(root, 'static');
  await mkdir(staticDirectory);
  await writeFile(
    path.join(staticDirectory, 'index.html'),
    '<!doctype html><meta name="ka-browser-capability" content="__KA_BROWSER_CAPABILITY__"><title>browser</title>',
    'utf8'
  );

  const legacy = createApplicationServer({ installationRoot: root, staticDirectory });
  legacy.listen(0, '127.0.0.1');
  await once(legacy, 'listening');
  const legacyPort = legacy.address().port;
  const legacyNavigation = await request(legacyPort, '/');
  assert.equal(legacyNavigation.status, 200);
  const legacyApi = await request(legacyPort, '/api/not-a-route');
  assert.equal(legacyApi.status, 404);
  await new Promise((resolve) => legacy.close(resolve));

  const secured = createApplicationServer({
    installationRoot: root,
    staticDirectory,
    browserMode: true,
    browserCapabilityToken: TOKEN
  });
  secured.listen(0, '127.0.0.1');
  await once(secured, 'listening');
  const port = secured.address().port;
  context.after(async () => {
    if (secured.listening) await new Promise((resolve) => secured.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${port}`;
  const navigation = await request(port, '/');
  assert.equal(navigation.status, 200);
  assert.equal(navigation.headers['set-cookie'], undefined);
  assert.match(navigation.text, new RegExp(`<meta name="ka-browser-capability" content="${TOKEN}"`, 'u'));
  assert.equal(navigation.headers['referrer-policy'], 'same-origin');

  const rejected = await request(port, '/api/not-a-route', { referer: `${origin}/` });
  assert.equal(rejected.status, 401);
  assert.equal(JSON.parse(rejected.text).error.code, 'BROWSER_TOKEN_REQUIRED');

  const accepted = await request(port, '/api/not-a-route', {
    referer: `${origin}/`,
    [BROWSER_CAPABILITY_HEADER]: TOKEN
  });
  assert.equal(accepted.status, 404);
  assert.equal(JSON.parse(accepted.text).error.code, 'NOT_FOUND');

  const protectedResources = [
    `/api/projects/project-1/series-assets/images/image-${'a'.repeat(64)}/content`,
    `/api/projects/project-1/gallery/trash/gallery-delete-${'b'.repeat(32)}/img-${'c'.repeat(64)}/content`,
    `/api/projects/project-1/gallery/revision-references/img-${'d'.repeat(64)}/content`
  ];
  for (const resource of protectedResources) {
    const authorizedPath = `${resource}?_ka_browser_token=${TOKEN}`;
    const authorized = await request(port, authorizedPath, { referer: `${origin}/gallery` });
    assert.notEqual(authorized.status, 401);
    assert.notEqual(authorized.status, 403);
    const head = await request(port, authorizedPath, { referer: `${origin}/gallery` }, 'HEAD');
    assert.notEqual(head.status, 401);
    assert.notEqual(head.status, 403);
    assert.equal((await request(port, resource, { referer: `${origin}/gallery` })).status, 401);
    assert.equal((await request(port, authorizedPath, { referer: `${origin}/gallery` }, 'POST')).status, 401);
  }
});
