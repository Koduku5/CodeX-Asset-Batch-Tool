import assert from 'node:assert/strict';
import test from 'node:test';

import { HttpError } from '../src/server/server-http.mjs';
import { toPublicHttpError } from '../src/server/public-http-error.mjs';
import { ScreenplayPipelineError } from '../src/server/screenplay-pipeline/contracts.mjs';
import { CurrentFormalAssetsError } from '../src/server/screenplay-pipeline/current-formal-assets.mjs';

test('screenplay pipeline domain errors become stable public HTTP errors', () => {
  const conflict = toPublicHttpError(new ScreenplayPipelineError(
    'IDENTITY_REVIEW_UNRESOLVED',
    '仍有待审核项',
  ));
  assert.ok(conflict instanceof HttpError);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.code, 'IDENTITY_REVIEW_UNRESOLVED');

  const unavailable = toPublicHttpError(new ScreenplayPipelineError(
    'CODEX_RUNTIME_UNAVAILABLE',
    'Codex 不可用',
  ));
  assert.ok(unavailable instanceof HttpError);
  assert.equal(unavailable.status, 503);

  const formalConflict = toPublicHttpError(new CurrentFormalAssetsError(
    'CURRENT_FORMAL_ASSETS_STALE',
    '正式资产已变化',
  ));
  assert.ok(formalConflict instanceof HttpError);
  assert.equal(formalConflict.status, 409);
});
