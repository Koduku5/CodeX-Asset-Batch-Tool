// Extraction categories describe local evidence; only individual actors may be
// reclassified during whole-script identity resolution. Source records stay intact.
export const isActorCategory = (category) => ['characters', 'extras'].includes(category);
export const actorSubjectKind = (candidate) => candidate?.category === 'characters'
  ? 'individual' : candidate?.category === 'extras' ? candidate.entity?.subjectKind ?? 'unknown' : null;
export const matchingDomain = (candidate) => isActorCategory(candidate.category) ? 'actors' : candidate.category;
export const canAssignCandidateCategory = (candidate, category) => Boolean(candidate && (
  candidate.category === category || (isActorCategory(category) && actorSubjectKind(candidate) === 'individual')
));
export const compatibleActorSubjects = (candidates) => {
  const kinds = new Set(candidates.map(actorSubjectKind).filter((kind) => kind && kind !== 'unknown'));
  return kinds.size <= 1;
};
