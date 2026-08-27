import assert from 'node:assert/strict';
import test from 'node:test';

import { createAccountIdentityHash } from '../src/server/codex-app-server/account-identity.mjs';

test('account identity hashes canonical JSON without exposing account values', () => {
  const first = createAccountIdentityHash({
    type: 'chatgpt',
    email: 'private@example.com',
    planType: 'pro',
    metadata: { workspace: 'alpha', flags: ['imagegen', true] }
  });
  const reordered = createAccountIdentityHash({
    metadata: { flags: ['imagegen', true], workspace: 'alpha' },
    planType: 'pro',
    email: 'private@example.com',
    type: 'chatgpt'
  });

  assert.match(first, /^[0-9a-f]{64}$/u);
  assert.equal(reordered, first);
  assert.equal(first.includes('private@example.com'), false);
  assert.notEqual(createAccountIdentityHash({
    type: 'chatgpt', email: 'other@example.com', planType: 'pro'
  }), first);
});

test('account identity hashing fails closed for absent or non-JSON identities', () => {
  for (const value of [null, undefined, {}, [], 'account']) {
    assert.throws(() => createAccountIdentityHash(value), TypeError);
  }
  assert.throws(
    () => createAccountIdentityHash({ id: undefined }),
    /JSON values/u
  );
  const cyclic = { id: 'account' };
  cyclic.self = cyclic;
  assert.throws(() => createAccountIdentityHash(cyclic), /cycles/u);
});
