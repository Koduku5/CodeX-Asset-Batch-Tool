import test from 'node:test';
import assert from 'node:assert/strict';
import { directoryProtagonistInput } from '../src/server/screenplay-pipeline/directory-importance-service.mjs';
import { protagonistReferenceExchange } from '../src/server/screenplay-pipeline/protagonist-reference-exchange.mjs';

test('association receives existing occurrence evidence when narrative extraction is absent', () => {
  const quote={episodeIndex:1,sceneIndex:1,sourceSpan:{startByte:0,endByte:27},text:'陆沉怒砸键盘。'};
  const directory={sourceFingerprint:'source',revision:'directory',narrativeEvents:[],
    entities:[{entityId:'entity-keyboard',category:'props',name:'键盘',aliases:[],identityFacts:[],relationships:[],evidence:[]}],
    visuals:[{entityId:'entity-keyboard',occurrenceFacts:[quote,quote]}]};
  const before=structuredClone(directory), input=directoryProtagonistInput(directory);
  assert.equal(input.entities[0].occurrenceEvidenceIds.length,1);
  assert.equal(input.evidence[0].text,quote.text);
  assert.deepEqual(directory,before);
});

test('short references roundtrip identities and evidence without rewriting source text or accepting invented references', () => {
  const input={entities:[{entityId:'entity-long-id',name:'主角',evidenceIds:['quote-long-id'],occurrenceEvidenceIds:['quote-long-id']}],
    evidence:[{evidenceId:'quote-long-id',text:'E1 Q1 entity-long-id'}],requiredSelection:['entity-long-id'],
    requestedLinks:[{entityId:'entity-long-id',protagonistEntityId:'entity-long-id'}]};
  const original=structuredClone(input), exchange=protagonistReferenceExchange(input);
  assert.equal(exchange.input.entities[0].entityId,'E1');
  assert.deepEqual(exchange.input.entities[0].occurrenceEvidenceIds,['Q1']);
  assert.equal(exchange.input.evidence[0].text,input.evidence[0].text);
  const output={selectedEntityIds:['E1'],evidenceIds:['Q1'],links:[{entityId:'E1',protagonistEntityId:'E1',evidenceIds:['Q1']}],reason:'E1 is a literal explanation'};
  assert.deepEqual(exchange.expand(output),{selectedEntityIds:['entity-long-id'],evidenceIds:['quote-long-id'],links:[{entityId:'entity-long-id',protagonistEntityId:'entity-long-id',evidenceIds:['quote-long-id']}],reason:output.reason});
  assert.equal(exchange.expand({selectedEntityIds:['E999']}).selectedEntityIds[0],'E999','unknown refs remain invalid against authoritative IDs');
  assert.deepEqual(input,original);
  assert.deepEqual(protagonistReferenceExchange(input).input,exchange.input,'replay mapping is deterministic');
});
