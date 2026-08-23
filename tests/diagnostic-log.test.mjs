import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createDiagnosticLogger } from '../src/server/diagnostic-log.mjs';
import { reportUnexpectedRequestError } from '../src/server/server.mjs';

test('diagnostic logger persists bounded redacted incidents and rotates old data', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-diagnostic-log-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const filePath = path.join(root, 'logs', 'sidecar-errors.jsonl');
  const previousToken = process.env.KA_DESKTOP_TOKEN;
  process.env.KA_DESKTOP_TOKEN = 'secret-token-that-must-not-be-written';
  try {
    const logger = createDiagnosticLogger({
      filePath,
      maxBytes: 4096,
      backups: 2,
      now: () => new Date('2026-08-24T01:02:03.000Z')
    });
    for (let index = 0; index < 8; index += 1) {
      await logger.writeError({
        incidentId: `incident-${index}`,
        method: 'PUT',
        pathname: '/api/projects/001/asset-queue-registration',
        error: new Error(`failure ${index} secret-token-that-must-not-be-written ${'x'.repeat(700)}`)
      });
    }
    const current = await readFile(filePath, 'utf8');
    const previous = await readFile(`${filePath}.1`, 'utf8');
    assert.match(current, /incident-7/u);
    assert.ok(Buffer.byteLength(current, 'utf8') <= 4096);
    assert.doesNotMatch(`${current}${previous}`, /secret-token-that-must-not-be-written/u);
    assert.match(`${current}${previous}`, /\[REDACTED\]/u);
  } finally {
    if (previousToken === undefined) delete process.env.KA_DESKTOP_TOKEN;
    else process.env.KA_DESKTOP_TOKEN = previousToken;
  }
});

test('unexpected request errors return a user-visible incident id and record the same id', async () => {
  const recorded = [];
  const response = await reportUnexpectedRequestError({
    diagnosticLogger: { writeError: async (event) => recorded.push(event) },
    request: { method: 'PUT', url: '/api/projects/001/asset-queue-registration?secret=ignored' },
    pathname: '/api/projects/001/asset-queue-registration',
    error: new Error('artifact runtime failed'),
    incidentId: 'incident-fixed-for-test'
  });
  assert.deepEqual(response.details, { incidentId: 'incident-fixed-for-test' });
  assert.match(response.message, /incident-fixed-for-test/u);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].incidentId, 'incident-fixed-for-test');
  assert.equal(recorded[0].pathname, '/api/projects/001/asset-queue-registration');

  const fallback = await reportUnexpectedRequestError({
    diagnosticLogger: { writeError: async () => { throw new Error('disk unavailable'); } },
    request: { method: 'GET', url: '/api/failure' },
    pathname: '/api/failure',
    error: new Error('original failure'),
    incidentId: 'incident-survives-log-failure'
  });
  assert.match(fallback.message, /incident-survives-log-failure/u);
});
