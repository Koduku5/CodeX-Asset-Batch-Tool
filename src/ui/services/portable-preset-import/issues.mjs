const cleanNullable = (value) => typeof value === 'string' && value ? value : null;

export function portablePresetIssue({
  fileName,
  presetIndex = null,
  presetId = null,
  code,
  path,
  message,
}) {
  return Object.freeze({
    fileName: String(fileName || '（未命名文件）'),
    presetIndex: Number.isInteger(presetIndex) ? presetIndex : null,
    presetId: cleanNullable(presetId),
    code: String(code || 'INVALID_PORTABLE_PRESET'),
    path: String(path || '$'),
    message: String(message || '便携预设无效'),
  });
}

const issueLabel = (issue) => {
  const preset = issue.presetIndex === null
    ? ''
    : ` / preset[${issue.presetIndex}]${issue.presetId ? ` ${issue.presetId}` : ''}`;
  return `${issue.fileName}${preset} / ${issue.path}: ${issue.message} (${issue.code})`;
};

export class PortablePresetImportError extends Error {
  constructor(issues) {
    const normalized = (Array.isArray(issues) ? issues : [issues])
      .filter(Boolean)
      .map((issue) => portablePresetIssue(issue));
    super(normalized.length ? normalized.map(issueLabel).join('\n') : '便携预设导入失败');
    this.name = 'PortablePresetImportError';
    this.code = 'PORTABLE_PRESET_IMPORT_FAILED';
    this.issues = Object.freeze(normalized);
  }
}

export function throwPortablePresetIssues(issues) {
  if (issues.length) throw new PortablePresetImportError(issues);
}
