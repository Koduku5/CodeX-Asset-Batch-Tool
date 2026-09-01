import { isDeepStrictEqual } from 'node:util';

import { fail } from './contracts.mjs';
import {
  EPISODE_CANDIDATE_CATEGORIES,
  jsonSha256
} from './episode-candidate-schema.mjs';

export const MERGE_REVIEW_REASONS = Object.freeze([
  'identity', 'visual_form', 'category', 'name', 'production_qualification'
]);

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

export const mergeAgentOutputSchema = ({ invocation, episodeCandidateResults }) => {
  const candidateIds = episodeCandidateResults.flatMap(({ candidates }) => (
    candidates.map(({ candidateId }) => candidateId)
  ));
  const candidateIdSchema = candidateIds.length > 0
    ? { type: 'string', enum: candidateIds }
    : { type: 'string', minLength: 1, maxLength: 0 };
  return Object.freeze({
    $id: `ka://screenplay-merge/${invocation.inputFingerprint}`,
    type: 'object',
    additionalProperties: false,
    required: ['operations'],
    properties: {
      operations: {
        type: 'array',
        maxItems: candidateIds.length,
        items: {
          type: 'object',
          additionalProperties: false,
          required: [
            'type', 'category', 'candidateIds', 'referenceCandidateId', 'reviewReasons',
            'inputFingerprint', 'rulesFingerprint'
          ],
          properties: {
            type: { type: 'string', const: 'group' },
            category: { type: 'string', enum: [...EPISODE_CANDIDATE_CATEGORIES] },
            candidateIds: {
              type: 'array', minItems: 1, uniqueItems: true,
              items: candidateIdSchema
            },
            referenceCandidateId: candidateIdSchema,
            reviewReasons: {
              type: 'array', uniqueItems: true,
              items: { type: 'string', enum: [...MERGE_REVIEW_REASONS] }
            },
            inputFingerprint: { type: 'string', const: invocation.inputFingerprint },
            rulesFingerprint: { type: 'string', const: invocation.rules.fingerprint }
          }
        }
      }
    }
  });
};

export const createAgentMergeInvocation = (
  invocation,
  episodeCandidateResults,
  predecessorGroups = []
) => ({
  ...structuredClone(invocation),
  episodeCandidateResults: structuredClone(episodeCandidateResults),
  predecessorGroups: structuredClone(predecessorGroups),
  outputSchema: structuredClone(mergeAgentOutputSchema({ invocation, episodeCandidateResults }))
});

export const assertAgentMergeInvocationIntact = (
  agentInvocation,
  invocation,
  episodeCandidateResults,
  predecessorGroups = []
) => {
  if (!exactKeys(agentInvocation, [
    ...MERGE_BINDING_KEYS, 'inputFingerprint', 'episodeCandidateResults', 'predecessorGroups',
    'outputSchema'
  ])
    || agentInvocation.inputFingerprint !== invocation.inputFingerprint
    || !sameJson(mergeBindingFrom(agentInvocation), mergeBindingFrom(invocation))
    || !sameJson(agentInvocation.episodeCandidateResults, episodeCandidateResults)
    || !sameJson(agentInvocation.predecessorGroups, predecessorGroups)
    || !sameJson(agentInvocation.outputSchema, mergeAgentOutputSchema({
      invocation, episodeCandidateResults
    }))
    || mergeBindingFingerprint(agentInvocation) !== invocation.inputFingerprint) {
    fail('MERGE_INVOCATION_TAMPERED', 'merge Agent invocation 绑定、前序分组或单集候选内容被篡改');
  }
};
