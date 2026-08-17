const CLOSED_NATIVE_SKILL_TASK_BOUNDARY = [
  '这是封闭式、无检索任务。除完整读取当前任务指定的原生 Skill 资源（SKILL.md 及明确要求的 reference）外，不要执行任何其他命令；尤其不要搜索示例、列目录、运行 rg，或读取项目与仓库文件。',
  '完成指定原生资源读取后，直接依据任务消息中的 JSON 和调用方提供的 output schema 作答；所需任务输入已全部提供。'
].join('\n');

export const withClosedNativeSkillTaskBoundary = (prompt) => {
  if (typeof prompt !== 'string' || prompt.trim().length === 0) {
    throw new TypeError('native Skill task prompt must be a nonempty string');
  }
  return `${CLOSED_NATIVE_SKILL_TASK_BOUNDARY}\n\n${prompt}`;
};
