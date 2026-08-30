import { isDeepStrictEqual } from 'node:util';

import { fail } from './contracts.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';

export const MERGE_BINDING_KEYS = Object.freeze([
  'blockId', 'members', 'candidateReceiptHashes', 'failedMembers', 'predecessor',
  'runFence', 'rules', 'sourceFingerprint'
]);

export const exactKeys = (value, keys) => value && typeof value === 'object'
  && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');

export const sameJson = (left, right) => isDeepStrictEqual(left, right);

export const mergeBindingFrom = (value) => ({
  blockId: value.blockId,
  members: structuredClone(value.members),
  candidateReceiptHashes: structuredClone(value.candidateReceiptHashes),
  failedMembers: structuredClone(value.failedMembers),
  predecessor: structuredClone(value.predecessor),
  runFence: structuredClone(value.runFence),
  rules: structuredClone(value.rules),
  sourceFingerprint: value.sourceFingerprint
});

export const mergeBindingFingerprint = (value) => jsonSha256(mergeBindingFrom(value));

export const createAgentMergeInvocation = (invocation, candidates) => ({
  ...structuredClone(invocation),
  candidates: structuredClone(candidates)
});

export const assertAgentMergeInvocationIntact = (agentInvocation, invocation, candidates) => {
  if (!exactKeys(agentInvocation, [...MERGE_BINDING_KEYS, 'inputFingerprint', 'candidates'])
    || agentInvocation.inputFingerprint !== invocation.inputFingerprint
    || !sameJson(mergeBindingFrom(agentInvocation), mergeBindingFrom(invocation))
    || !sameJson(agentInvocation.candidates, candidates)
    || mergeBindingFingerprint(agentInvocation) !== invocation.inputFingerprint) {
    fail('MERGE_INVOCATION_TAMPERED', 'merge Agent invocation 绑定或候选内容被篡改');
  }
};
