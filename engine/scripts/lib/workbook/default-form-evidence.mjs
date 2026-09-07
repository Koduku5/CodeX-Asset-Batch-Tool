const normalize = (value) => typeof value === 'string' ? value.normalize('NFC').trim() : value;
const labels = ['基础形态', '默认形态', '是否基础形态', '是否默认形态'];

export const readDefaultFormEvidence = ({ headers, row, formulas = [] }) => {
  const columns = headers.flatMap((header, index) => labels.includes(normalize(header)) ? [index] : []);
  if (columns.length > 1) return { isDefault: null, source: 'column', reason: '基础形态标记列重复' };
  if (columns.length) {
    const index = columns[0];
    const value = normalize(row[index]);
    if (formulas[index] || typeof value === 'string' && /^[=+@]/u.test(value)) {
      return { isDefault: null, source: 'column', reason: '基础形态标记不能是公式' };
    }
    const reasonIndex = headers.findIndex((header) => normalize(header) === '基础形态依据');
    const reason = reasonIndex >= 0 && !formulas[reasonIndex] && typeof row[reasonIndex] === 'string'
      ? row[reasonIndex].trim() : '';
    if ([true, '是', 'true'].includes(value)) return { isDefault: true, source: 'column',
      reason: reason ? `沿用来源判断：${reason}` : '沿用表中已确认的基础形态' };
    if ([false, '否', 'false'].includes(value)) return { isDefault: false, source: 'column', reason: '表中明确标为非基础形态' };
    // A blank explicit column means the upstream decision is unresolved.
    return { isDefault: null, source: 'column', reason: '来源尚未确认基础形态' };
  }
  return { isDefault: null, source: null, reason: '来源没有明确的基础形态判断' };
};
