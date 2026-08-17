import path from 'node:path';

export const GALLERY_REVISION_HANDOFF_VERSION = 1;
export const GALLERY_REVISION_BATCH_ID_PATTERN = /^rev-batch-[a-f0-9]{32}$/u;

const PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;

export class GalleryRevisionHandoffError extends Error {
  constructor(code, message, { status = 409, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'GalleryRevisionHandoffError';
    this.code = code;
    this.status = status;
  }
}

export const failGalleryRevisionHandoff = (code, message, options) => {
  throw new GalleryRevisionHandoffError(code, message, options);
};

const requireSafeProjectId = (value) => {
  if (typeof value !== 'string' || !PROJECT_ID_PATTERN.test(value)) {
    failGalleryRevisionHandoff('INVALID_PROJECT_ID', '项目编号无效', { status: 400 });
  }
  return value;
};

const requireBatchId = (value) => {
  if (typeof value !== 'string' || !GALLERY_REVISION_BATCH_ID_PATTERN.test(value)) {
    failGalleryRevisionHandoff('INVALID_REVISION_BATCH_ID', '返修批次编号无效', { status: 400 });
  }
  return value;
};

const requireAbsolutePath = (value, label) => {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) {
    failGalleryRevisionHandoff('REVISION_HANDOFF_CONTEXT_INVALID', `${label}无效`, { status: 500 });
  }
  return path.resolve(value);
};

const makeWorkerPayload = ({
  projectId,
  batchId,
  projectRoot,
  builtinImagegenSkillPath,
  softwareScriptsRoot,
  resume
}) => [
  '<KA_IMAGEGEN_WORKER_PAYLOAD>',
  '模式：revision-worker',
  `软件项目编号：${JSON.stringify(projectId)}`,
  `唯一项目根：${JSON.stringify(projectRoot)}`,
  `返修批次编号：${JSON.stringify(batchId)}`,
  `软件级通用 Skill：${JSON.stringify(builtinImagegenSkillPath)}`,
  `软件脚本根：${JSON.stringify(softwareScriptsRoot)}`,
  '你是这个软件项目的图库返修执行任务。先从头到尾完整读取上述软件级 .agents/skills/ka-builtin-imagegen/SKILL.md，再严格按 revision-worker 模式执行；不得切换到普通 worker、retry-worker 或 API 出图。',
  resume
    ? '本次是持久化恢复派发。首次运行 get_next_image_revision_job.mjs 必须携带精确 --batch-id 和 --resume；恢复完成后再按本批次逐项领取。每项只把 sourceImage 作为唯一 referenced_image_paths 并使用 effectivePrompt，不得读取其他图库图片、批次或完整队列。'
    : '只通过 get_next_image_revision_job.mjs 并携带精确 --batch-id 原子领取本批次任务。如返回 REVISION_RESUME_REQUIRED，只可对同一批次追加 --resume 恢复。每次只处理返回的一项，只把 sourceImage 作为唯一 referenced_image_paths 并使用 effectivePrompt；不得读取其他图库图片、批次或完整队列。',
  'image_gen 成功后把 PNG 放到任务返回的精确 outputPath，按返回的 workerReceipt 契约原子写入实际使用的完整 Prompt，再调用 update_image_revision_progress.mjs 完成回写；失败也必须通过固定脚本回写并释放锁。',
  '不得覆盖源图或正式资产图，不得自行设置图库当前版本。遇到锁、指纹、路径、收据或恢复状态异常时立即停止，不得删除或伪造锁。',
  '</KA_IMAGEGEN_WORKER_PAYLOAD>'
].join('\n');

export const makeGalleryRevisionHandoffText = (input) => {
  const projectId = requireSafeProjectId(input?.projectId);
  const batchId = requireBatchId(input?.batchId);
  const projectRoot = requireAbsolutePath(input?.projectRoot, '项目根');
  const builtinImagegenSkillPath = requireAbsolutePath(
    input?.builtinImagegenSkillPath,
    '内置 ImageGen Skill 路径'
  );
  const softwareScriptsRoot = requireAbsolutePath(input?.softwareScriptsRoot, '软件脚本根');
  const workerTitle = `返修｜${projectId}`;
  const workerDirectoryName = `ka-image-revision-${projectId}`;
  return [
    '模式：dispatch',
    '这是用户在图库中明确提交的图片返修批次。当前任务只负责在 Codex App 中新建或复用该软件项目的用户可见返修任务，不得在当前任务领取队列或调用 image_gen。',
    `软件项目编号：${JSON.stringify(projectId)}`,
    `返修批次编号：${JSON.stringify(batchId)}`,
    `返修任务标题：${JSON.stringify(workerTitle)}`,
    `独立任务目录名：${JSON.stringify(workerDirectoryName)}`,
    `软件级通用 Skill：${JSON.stringify(builtinImagegenSkillPath)}`,
    `软件脚本根：${JSON.stringify(softwareScriptsRoot)}`,
    '先完整读取上述 .agents/skills/ka-builtin-imagegen/SKILL.md，并严格执行 dispatch 模式。只复用标题和独立任务目录名都精确匹配的 projectless 返修任务；不存在时新建。不得进入外部 Codex 项目或创建 worktree。',
    '把下面完整的 KA_IMAGEGEN_WORKER_PAYLOAD 原样作为初始指令或后续消息发送，再固定并打开该任务；禁止删改 Payload。',
    makeWorkerPayload({
      projectId,
      batchId,
      projectRoot,
      builtinImagegenSkillPath,
      softwareScriptsRoot,
      resume: input?.resume === true
    })
  ].join('\n');
};
