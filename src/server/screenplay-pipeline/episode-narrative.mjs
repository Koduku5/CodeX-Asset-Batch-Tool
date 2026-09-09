import { createHash } from 'node:crypto';
import { locateKeyEvidence } from './key-evidence.mjs';
import { fail } from './contracts.mjs';

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const object = (properties) => ({ type: 'object', additionalProperties: false,
  properties, required: Object.keys(properties) });
const text = { type: 'string', minLength: 1, maxLength: 4000, pattern: '\\S' };

// Participants refer to original text, never to a sibling Agent's not-yet-created IDs.
export const episodeNarrativeOutputSchema = ({ episodeIndex, sourceFingerprint, quoteSchema, version = 8 }) => ({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: `https://ka.local/schemas/episode-narrative/narrative/v${version}`,
  ...object({
    episodeIndex: { type: 'integer', const: episodeIndex },
    category: { type: 'string', const: 'narrative' },
    sourceFingerprint: { type: 'string', const: sourceFingerprint },
    narrativeEvents: { type: 'array', maxItems: 1000, items: object({
      summary: text,
      participants: { type: 'array', maxItems: 100, items: object({
        name: { ...text, maxLength: 200 }, role: text,
        evidence: { type: 'array', minItems: 1, maxItems: 100, items: quoteSchema }
      }) },
      evidence: { type: 'array', minItems: 1, maxItems: 100, items: quoteSchema }
    }) }
  })
});

export const canonicalEpisodeNarrative = ({ output, episode, document }) => {
  const seen = new Set();
  return output.narrativeEvents.map((event, index) => {
    const evidence = event.evidence.map((quote) => locateKeyEvidence({ quote, episode, document }));
    const participants = event.participants.map((participant) => ({
      name: participant.name.trim(), role: participant.role.trim(),
      evidence: participant.evidence.map((quote) => locateKeyEvidence({ quote, episode, document }))
    }));
    const value = { summary: event.summary.trim(), participants, evidence };
    const fingerprint = hash(value);
    if (!value.summary || participants.some((item) => !item.name || !item.role)
      || seen.has(fingerprint)) fail('NARRATIVE_EVENT_INVALID', '剧情事件为空或重复');
    seen.add(fingerprint);
    return { eventId: `NARRATIVE-EP${episode.episodeIndex}-narrative-${index + 1}`,
      episodeIndex: episode.episodeIndex, sourceFingerprint: document.sourceFingerprint, ...value };
  });
};

export const independentNarrativeEvents = (results) => results.flatMap((result) =>
  (result.checkpoints ?? []).filter((checkpoint) => checkpoint.category === 'narrative')
    .flatMap((checkpoint) => checkpoint.narrativeEvents ?? []));

const normalized = (value) => value.normalize('NFKC').trim().toLocaleLowerCase();
const overlaps = (left, right) => left.sceneIndex === right.sceneIndex
  && left.sourceSpan.startByte < right.sourceSpan.endByte
  && right.sourceSpan.startByte < left.sourceSpan.endByte;

// A bounded retrieval hint, not an identity verdict. Ambiguous matches remain a set.
export const narrativeParticipantCandidates = (participant, event, candidates) =>
  candidates.filter((candidate) => candidate.episodeIndex === event.episodeIndex
    && [candidate.entity?.name ?? candidate.proposedName, ...(candidate.entity?.aliases ?? []).map((alias) => alias.name)]
      .some((name) => normalized(name) === normalized(participant.name))
    && (participant.evidence ?? []).some((quote) =>
      [...(candidate.entity?.evidence ?? []), ...candidate.occurrenceFacts, ...(candidate.keyEvidence ?? [])]
        .some((fact) => overlaps(quote, fact))));
