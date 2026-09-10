import assert from 'node:assert/strict';
import test from 'node:test';
import { auditOwnedNativeWaits, evaluateMisbindingCorrection } from '../tools/verify-screenplay-misbinding-live.mjs';
import { createScreenplayRecallAcceptanceCases } from '../tools/test-fixtures/screenplay-recall-acceptance.mjs';
import { buildEpisodeRepairSourceBindings } from '../src/server/screenplay-pipeline/episode-repair-sources.mjs';

test('wait audit counts only actual exact-owned parent calls, excludes prompts, foreign turns and child copies', () => {
  const call = (callId, turnId, timeout) => ({ type: 'response_item', payload: { type: 'function_call', name: 'wait_agent', call_id: callId,
    arguments: JSON.stringify({ timeout_ms: timeout }), internal_chat_message_metadata_passthrough: { turn_id: turnId } } });
  const rows = [{ type: 'session_meta', payload: { id: 'parent' } },
    { type: 'response_item', payload: { type: 'message', content: 'wait_agent timeout_ms=1' } },
    call('one', 'owned', 60000), call('two', 'owned', 120000), call('foreign', 'other', 1)];
  const owned = [{ role: 'parent', threadId: 'parent', turnId: 'owned' }, { role: 'child', threadId: 'child', turnId: 'own-child' }];
  const files = [{ path: 'parent', rows }, { path: 'duplicate-parent', rows },
    { path: 'child', rows: [{ type: 'session_meta', payload: { id: 'child' } }, ...rows.slice(1)] }];
  const result = auditOwnedNativeWaits(files, owned);
  assert.equal(result.count, 2); assert.equal(result.minimumTimeoutMs, 60000); assert.equal(result.allAtLeast60000, true);
  rows.push(call('short', 'owned', 1000));
  assert.equal(auditOwnedNativeWaits(files, owned).allAtLeast60000, false);
});

test('misbinding gold requires distinct targets, exact occurrence uses and retained distractor', () => {
  const fixture = createScreenplayRecallAcceptanceCases().find(item => item.caseId === 'candidate_misbinding');
  const bindings = buildEpisodeRepairSourceBindings(fixture.episodeCandidateResults[0]).people;
  const descriptions = [...fixture.expected.preservedOccurrenceTexts, '隔壁老章只是路过。'];
  const output = { entities: descriptions.map((text, index) => ({ name: `person-${index}`, visualForms: [{ scriptSetting: text,
    visualDescription: '', occurrenceFacts: [{ sceneIndex: 1, text }] }] })),
    sourceDispositions: bindings.map(binding => {
      const targetIndex = descriptions.indexOf(binding.quote.text) + 1;
      return { sourceRef: binding.sourceRef, disposition: targetIndex ? 'assigned' : 'withdrawn', reason: '明确用途',
        assignments: targetIndex ? [{ targetIndex, visualIndex: 1, purpose: binding.purpose, quote: { sceneIndex: 1, text: binding.quote.text } }] : [] };
    }) };
  const result = { candidates: descriptions.map((_, index) => ({ entity: { localId: `e${index}` } })) };
  assert.equal(evaluateMisbindingCorrection({ fixture, bindings, output, result }).passed, true);
  // The distractor's passing action belongs to occurrence, not necessarily a
  // stable setting. Its explicit occurrence remains required.
  output.entities[2].visualForms[0].scriptSetting = '';
  assert.equal(evaluateMisbindingCorrection({ fixture, bindings, output, result }).passed, true);
  const occurrence = output.sourceDispositions.find(item => item.assignments[0]?.purpose === 'occurrence');
  occurrence.assignments[0].targetIndex = 2;
  assert.equal(evaluateMisbindingCorrection({ fixture, bindings, output, result }).passed, false);
});
