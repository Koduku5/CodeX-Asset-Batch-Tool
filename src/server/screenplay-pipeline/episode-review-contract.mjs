const invalid = message => {
  throw Object.assign(new Error(message), { code: 'EPISODE_PARENT_REVIEW_INVALID' });
};
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const validSpan = span => record(span) && Number.isSafeInteger(span.startByte)
  && Number.isSafeInteger(span.endByte) && span.startByte >= 0 && span.endByte > span.startByte;

export const EPISODE_REVIEW_INSTRUCTIONS = `审核使用各分类 task.prompt 的同一业务标准，不能另立分类或证据口径。
最终仅返回 {"accepted":["通过的 category"],"rework":[{"category":"需修正的 category","instruction":"具体对象、字段与错误及应修改内容","ruleBasis":"从该分类 task.prompt 逐字引用适用的一段连续规则","evidence":[{"sceneIndex":1,"text":"在当前完整 episode 对应场次唯一定位的连续原文"}],"reconsiderationReason":"若重开此前已接受且未变的分类，解释什么具体反证或此前漏审使旧判断不成立；首次审核填空字符串"}]}。
每分类恰好在 accepted 或 rework 中出现一次。返工必须同时有对应分类规则和具体原文依据；quoteTable 重复表达、编号归并等宿主可无损处理的事项不构成语义错误，命名偏好及未丢信息的事件拆分偏好也不能独自阻断。
已接受记录见 acceptedResults。重开这些未变答卷时，必须填写 reconsiderationReason；可以诚实承认此前漏审原文中已有的错误，不能把旧材料冒充新增反证。不能为追求稳定而将真实错误标为通过。
每轮一次列出当前可发现的全部实质问题，并在首次审核检查来源用途、关系方向、身份限定、事件参与者及因果；不得逐轮追加仅为表述偏好的要求。`;

function validateSource(evidence, episode) {
  if (!record(episode) || typeof episode.text !== 'string' || !validSpan(episode.sourceSpan)
    || !Array.isArray(episode.scenes)) invalid('父审核缺少当前单集来源及场次范围');
  const bytes = Buffer.from(episode.text, 'utf8'), base = episode.sourceSpan.startByte;
  if (bytes.length !== episode.sourceSpan.endByte - base) invalid('父审核单集文字与来源范围不一致');
  for (const quote of evidence) {
    if (!record(quote) || !Number.isSafeInteger(quote.sceneIndex) || quote.sceneIndex < 1
      || !nonempty(quote.text)) invalid('父审核返工原文引用字段无效');
    const scenes = episode.scenes.filter(scene => scene.sceneIndex === quote.sceneIndex);
    const span = scenes[0]?.sourceSpan;
    if (scenes.length !== 1 || !validSpan(span) || span.startByte < base
      || span.endByte > episode.sourceSpan.endByte) invalid('父审核返工引用场次不属于当前单集');
    let sceneText;
    try {
      sceneText = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(span.startByte - base, span.endByte - base));
    } catch { invalid('父审核场次来源不是完整的 UTF-8 原文'); }
    const start = sceneText.indexOf(quote.text);
    if (start < 0 || sceneText.indexOf(quote.text, start + 1) !== -1) {
      invalid('父审核返工依据必须在指定场次唯一定位，不能改写或拼接原文');
    }
  }
}

// This validates review provenance, not whether the model's semantic conclusion is correct.
// acceptedCategories comes from the host's durable acceptance record for unchanged outputs.
export function validateEpisodeReview(review, { tasks, episode, acceptedCategories = [] }) {
  if (!Array.isArray(tasks) || !tasks.length || !Array.isArray(acceptedCategories)) {
    invalid('父审核缺少任务及原接受记录');
  }
  if (!record(review) || !Array.isArray(review.accepted) || !Array.isArray(review.rework)) {
    invalid('主会话审核答卷必须包含 accepted 和 rework 数组');
  }
  const expected = tasks.map(task => task.category);
  const addressed = [...review.accepted, ...review.rework.map(item => item?.category)];
  if (new Set(expected).size !== expected.length || new Set(addressed).size !== expected.length
    || addressed.length !== expected.length || addressed.some(category => !expected.includes(category))) {
    invalid('主会话审核答卷缺少对应任务或包含重复任务');
  }
  for (const item of review.rework) {
    const task = tasks.find(task => task.category === item.category);
    if (!nonempty(item.instruction) || !nonempty(item.ruleBasis)
      || typeof task.prompt !== 'string' || !task.prompt.includes(item.ruleBasis)
      || !Array.isArray(item.evidence) || !item.evidence.length
      || typeof item.reconsiderationReason !== 'string') {
      invalid('父审核返工必须包含具体修改、对应分类规则原文、来源证据和重审说明字段');
    }
    if (acceptedCategories.includes(item.category) && !nonempty(item.reconsiderationReason)) {
      invalid('重开此前已接受且未变的分类必须说明具体反证或此前漏审');
    }
    validateSource(item.evidence, episode);
  }
  return structuredClone(review);
}
