const CLOSED_NATIVE_SKILL_TASK_BOUNDARY = [
  '这是封闭式、无检索任务。原生 Skill 资源已由可信宿主完整装填在任务末尾；直接阅读装填内容，不要执行任何命令、调用工具、搜索示例、列目录、运行 rg，或读取项目与仓库文件。',
  '阅读全部装填资源后，直接依据任务消息中的 JSON 和调用方提供的 output schema 作答；所需任务输入已全部提供。'
].join('\n');

const CACHE_FIRST_NATIVE_SKILL_TASK_BOUNDARY = [
  '这是封闭式、无检索任务。原生 Skill 资源已由可信宿主完整装填在稳定前缀中；直接阅读装填内容，不要执行任何命令、调用工具、搜索示例、列目录、运行 rg，或读取项目与仓库文件。',
  '先阅读全部装填资源，再处理 task-input 中的当前任务；直接依据任务 JSON 和调用方提供的 output schema 作答。'
].join('\n');

const resourceNameOrder = (left, right) => {
  const leftRank = left.name === 'SKILL.md' ? 0 : 1;
  const rightRank = right.name === 'SKILL.md' ? 0 : 1;
  if (leftRank !== rightRank) return leftRank - rightRank;
  if (left.name < right.name) return -1;
  if (left.name > right.name) return 1;
  if (left.content < right.content) return -1;
  if (left.content > right.content) return 1;
  return 0;
};

const stableSkillResources = (resources) => resources.map((resource) => ({
  name: resource.name,
  content: resource.content
})).sort(resourceNameOrder);

const CACHE_TASK_INPUT_MARKERS = Object.freeze([
  '\n输入：\n',
  '\n组件输入：\n'
]);

const splitCacheTaskPrompt = (prompt) => {
  let boundary = -1;
  let marker = '';
  for (const candidate of CACHE_TASK_INPUT_MARKERS) {
    const offset = prompt.lastIndexOf(candidate);
    if (offset > boundary) {
      boundary = offset;
      marker = candidate;
    }
  }
  if (boundary < 0) {
    return {
      contract: '全部装填资源已就绪；只处理下方 task-input 中的当前任务。',
      input: prompt
    };
  }
  const inputOffset = boundary + marker.length;
  return {
    contract: prompt.slice(0, inputOffset),
    input: prompt.slice(inputOffset)
  };
};

export const withClosedNativeSkillTaskBoundary = (
  prompt,
  { skillId, resources, cacheFirstPrompt = false }
) => {
  if (typeof prompt !== 'string' || prompt.trim().length === 0) {
    throw new TypeError('native Skill task prompt must be a nonempty string');
  }
  if (typeof skillId !== 'string' || skillId.length === 0
    || !Array.isArray(resources) || resources.length === 0
    || resources.some((resource) => (
      !resource || typeof resource !== 'object' || Array.isArray(resource)
      || typeof resource.name !== 'string' || resource.name.length === 0
      || typeof resource.content !== 'string'
    ))
    || new Set(resources.map((resource) => resource.name)).size !== resources.length) {
    throw new TypeError('native Skill resources must be populated');
  }
  if (typeof cacheFirstPrompt !== 'boolean') {
    throw new TypeError('cacheFirstPrompt must be a boolean');
  }
  const taskPrompt = prompt
    .replaceAll(`$${skillId}`, '当前任务已装填的原生 Skill')
    .replace(
      /^在生成任何回执前，[^\n]+\n必须实际执行下面这条只读命令[^\n]*：\nGet-Content[^\n]+\n读取成功后，/mu,
      '全部装填资源已就绪；'
    );
  if (cacheFirstPrompt) {
    const sortedResources = stableSkillResources(resources);
    const cacheTask = splitCacheTaskPrompt(taskPrompt);
    return `${CACHE_FIRST_NATIVE_SKILL_TASK_BOUNDARY}`
      + `\n\n<native-skill-resources-json>\n${JSON.stringify(sortedResources)}\n</native-skill-resources-json>`
      + `\n\n<stable-task-contract>\n${cacheTask.contract}\n</stable-task-contract>`
      + `\n\n<task-input>\n${cacheTask.input}\n</task-input>`;
  }
  return `${CLOSED_NATIVE_SKILL_TASK_BOUNDARY}\n\n${taskPrompt}`
    + `\n\n<native-skill-resources-json>\n${JSON.stringify(resources)}\n</native-skill-resources-json>`;
};
