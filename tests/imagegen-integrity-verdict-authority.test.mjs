import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createImagegenIntegrityVerdictAuthority
} from '../src/server/imagegen-recovery/integrity-verdict-authority.mjs';

test('integrity verdict authority accepts only its exact in-memory capability', () => {
  const authority = createImagegenIntegrityVerdictAuthority();
  const verdict = authority.issue({ action: 'recheck_quarantined_result' });
  assert.equal(authority.verify(verdict), verdict);
  assert.throws(() => authority.verify({ ...verdict }), {
    code: 'IMAGEGEN_INTEGRITY_VERDICT_UNTRUSTED'
  });
});
