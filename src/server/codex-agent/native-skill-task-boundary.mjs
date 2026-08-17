const CLOSED_NATIVE_SKILL_TASK_BOUNDARY = [
  '这是封闭式、无检索任务。原生 Skill 资源已由可信宿主完整装填在任务末尾；直接阅读装填内容，不要执行任何命令、调用工具、搜索示例、列目录、运行 rg，或读取项目与仓库文件。',
  '阅读全部装填资源后，直接依据任务消息中的 JSON 和调用方提供的 output schema 作答；所需任务输入已全部提供。'
].join('\n');

export const withClosedNativeSkillTaskBoundary = (prompt, { skillId, resources }) => {
  if (typeof prompt !== 'string' || prompt.trim().length === 0) {
    throw new TypeError('native Skill task prompt must be a nonempty string');
  }
  if (typeof skillId !== 'string' || skillId.length === 0
    || !Array.isArray(resources) || resources.length === 0) {
    throw new TypeError('native Skill resources must be populated');
  }
  const taskPrompt = prompt
    .replaceAll(`$${skillId}`, '当前任务已装填的原生 Skill')
    .replace(
      /^在生成任何回执前，[^\n]+\n必须实际执行下面这条只读命令[^\n]*：\nGet-Content[^\n]+\n读取成功后，/mu,
      '全部装填资源已就绪；'
    );
  return `${CLOSED_NATIVE_SKILL_TASK_BOUNDARY}\n\n${taskPrompt}`
    + `\n\n<native-skill-resources-json>\n${JSON.stringify(resources)}\n</native-skill-resources-json>`;
};
