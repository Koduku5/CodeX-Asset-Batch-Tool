// Only presentation is condensed here. Source qualifications and evidence remain
// available in the reader; extraction is responsible for semantic conclusions.
const text = value => typeof value === 'string' ? value.trim() : '';
const genericAliases = new Set(['这孩子', '那孩子', '那个谁', '那谁', '这个人', '那个人', '此人', '客官', '客人', '少年', '孩子', '男子', '女子', '你', '我', '他', '她', '他们', '她们']);
export const isDistinctiveAlias = name => Boolean(text(name)) && !genericAliases.has(text(name));
const compact = value => text(value).replace(/[（(][^（）()]*[）)]/gu, '').trim();
function qualified(value, qualification) {
  const q = [text(qualification), ...(text(value).match(/[（(][^（）()]*[）)]/gu) ?? [])].join('；');
  const positiveQualification = q.replace(/(?:并非|并不是|不是|并未|未曾|未)(?:自称|假扮|冒充|传闻|曾任|任职)/gu, '');
  let result = compact(value).split(/[，,；;]/u).filter(part => !/^(?:并非|并不是|不是)/u.test(part.trim())).join('，');
  if (!result || /^(?:并非|并不是|不是)/u.test(result)) return '';
  // A rejected claim cannot become a positive identity by hiding its evidence.
  if (/(?:否定|否认)(?:该|此|这一)?身份|未曾任职/u.test(q)
    || ['不是', '并非', '并不是'].some(word => [result, `真正的${result}`, `真正${result}`].some(label => q.includes(`${word}${label}`)))) return '';
  if (/曾任|曾为|过去身份|原任|曾经/u.test(positiveQualification) && !/曾|原任|前任/u.test(result)) result = `曾为${result}`;
  else if (/暂任/u.test(positiveQualification) && !/暂任/u.test(result)) result = `暂任${result}`;
  if (/假扮|冒充/u.test(positiveQualification) && !/假扮|冒充/u.test(result)) result = `假扮${result}`;
  if (/自称/u.test(positiveQualification) && !/自称/u.test(result)) result = `自称${result}`;
  if (/传闻|据说/u.test(positiveQualification) && !/据传|据说/u.test(result)) result = `据传${result}`;
  if (/未确认|未获确认|不确定|待核/u.test(positiveQualification) && !/待核|自称|据传/u.test(result)) result = `待核实：${result}`;
  return result;
}
export const identityFactSummary = fact => qualified(fact.statement, fact.qualification);
export const roleIdentitySummary = facts => [...new Set((facts ?? []).map(identityFactSummary).filter(Boolean))].join('；');
export function relationshipFactSummary(fact) {
  const name = text(fact.targetName), relation = qualified(fact.relation, fact.qualification).replace(/^兄长$/u, '哥哥');
  // Anonymous inverse kinship labels describe no usable second person.
  if (!name || !relation || /^(?:弟弟|妹妹|哥哥|姐姐|兄长|母亲|父亲|儿子|女儿)$/u.test(name)
    || /^(?:初次见面的对象|同场出现者)$/u.test(relation)) return '';
  const prefix = relation.match(/^(?:(?:自称|据传|假扮|曾为|暂任|待核实：))+/u)?.[0] ?? '';
  // Recruitment describes how the relation formed; retain its role and qualifier.
  // Do not split arbitrary possessive chains such as “哥哥的同学”.
  const role = relation.slice(prefix.length).replace(/^(?:正式)?(?:招募|雇佣|聘用|录用)其(?:为|担任)[^的]+的(?=\S)/u, '').replace(/^兄长$/u, '哥哥');
  return `${prefix}${name}的${role}`;
}
export const relationshipsSummary = facts => [...new Set((facts ?? []).map(relationshipFactSummary).filter(Boolean))].join('；');
