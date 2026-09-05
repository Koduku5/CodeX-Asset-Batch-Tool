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
export const ACTOR_CANDIDATE_PROMPT = `角色／群演只作本集初步分类，不预测后续集剧情。只看本集无法确认专属身份的单人 NPC 暂归 extras，保留能区分该个体的行为、指称和原文证据；单独参与事件的具体成员不能只压成群体记录。同一具体出场不要在角色与群演重复登记。若 schema 包含 subjectKind：individual=单个具体出场主体，group=群体视觉体系，unknown=原文不足以判断；身份名称未知不等于单人／群体未知。群体和被明确区分的成员分别记录，不能将成员别名附给整个群体。`;
export const ACTOR_CLASSIFICATION_PROMPT = `角色／群演是单集初步分类，不能阻止跨集身份比较。先核对原文中的身份、揭露和反例，再决定最终 category；剧情重要性等级不参与分类。
characters 表示需要保持专属身份的具体人物；extras 可以是可替换单人或群体体系。extras 的 subjectKind=individual 才能与 characters 跨类别归并或改类；group 和 unknown 不得当作某个具体人物。群体中的特定成员必须有独立候选，群体仍独立保留。
身份确认后，同一 identityCandidateId 的各视觉组必须使用一致的最终 category。早期单人群演可随后期身份揭露归 characters；缺乏专属身份需求的个体可归 extras。原文未确认同一人、单人／群体不明或分类依据不足时返回 pending 并注明 identity/category；同名岗位、出场频率、等级高低都不能证明身份。不确定时保留原候选分类，不能强行合并。`;
