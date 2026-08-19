import path from 'node:path';

export const GALLERY_REVISION_HANDOFF_VERSION = 3;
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
  projectName,
  batchId,
  projectRoot,
  softwareScriptsRoot,
  resume,
  businessType,
  slot,
  concurrency
}) => [
  '<KA_IMAGEGEN_WORKER_PAYLOAD>',
  '模式：gallery-worker',
  `软件项目编号：${JSON.stringify(projectId)}`,
  `项目名称：${JSON.stringify(projectName)}`,
  `唯一项目根：${JSON.stringify(projectRoot)}`,
  `返修批次编号：${JSON.stringify(batchId)}`,
  `软件脚本根：${JSON.stringify(softwareScriptsRoot)}`,
  `图库池槽位：${slot}/${concurrency}`,
  `你是这个软件项目的图库${businessType}执行任务；不要读取任何 Skill、项目资料、字段合同或完整队列。`,
  resume
    ? '本次是持久化恢复派发；start 会自动恢复本槽位未完成的 claim，不得读取或修改恢复文件。'
    : '从 start 开始原子领取；不得自行读取图库队列、进度或锁文件。',
  `只运行统一命令 imagegen_worker.mjs 的 gallery 池，固定参数为 --execution-id "execution-${batchId.slice('rev-batch-'.length)}" --batch-id ${JSON.stringify(batchId)} --slot ${slot} --concurrency ${concurrency}。`,
  '保持静默：不得在 commentary、普通回复、任务标题或转述中显示、复述或解释 imagegenRequest.prompt，也不得把领取命令的 JSON 输出回显给用户。start 返回一项 imagegenRequest 后，立即将 prompt 逐字原样交给 image_gen，并且只传它的 referenced_image_paths；不得拼接约束、返修意见或源图路径。',
  '成功后把 ImageGen 返回的实际 PNG 路径交给 complete-and-next 的 --generated-path；失败只向 fail-and-next 传固定错误码。命令会记录证据、图库回执并原子领取下一项；重复到 done。',
  `领取到资产后，使用任务重命名能力和返回的 assetName，立即将当前任务标题更新为“${businessType}｜${projectName}｜<assetName>｜${slot}/${concurrency}”。若命令返回 done=true：paused 时改为“${businessType}｜${projectName}｜已暂停｜${slot}/${concurrency}”，busy 时改为“${businessType}｜${projectName}｜准备中｜${slot}/${concurrency}”，否则改为“${businessType}｜${projectName}｜已完成｜${slot}/${concurrency}”，然后结束。`,
  '不得覆盖源图或正式资产图，不得自行设置图库当前版本。遇到锁、指纹、路径、收据或恢复状态异常时立即停止，不得删除或伪造锁。',
  '</KA_IMAGEGEN_WORKER_PAYLOAD>'
].join('\n');

export const makeGalleryRevisionHandoffText = (input) => {
  const projectId = requireSafeProjectId(input?.projectId);
  const batchId = requireBatchId(input?.batchId);
  const projectRoot = requireAbsolutePath(input?.projectRoot, '项目根');
  const softwareScriptsRoot = requireAbsolutePath(input?.softwareScriptsRoot, '软件脚本根');
  const projectName = typeof input?.projectName === 'string' && input.projectName.trim()
    ? input.projectName.trim()
    : projectId;
  const concurrency = Number.isInteger(input?.concurrency)
    && input.concurrency >= 1 && input.concurrency <= 4
    ? input.concurrency
    : 3;
  const businessType = input?.batchKind === 'derivation' ? '衍生' : '返修';
  const workerTitles = Array.from(
    { length: concurrency },
    (_, index) => `${businessType}｜${projectName}｜准备中｜${index + 1}/${concurrency}`
  );
  const workerDirectoryName = `ka-image-${input?.batchKind === 'derivation' ? 'derivation' : 'revision'}-${projectId}`;
  return [
    '模式：dispatch',
    `这是用户在图库中明确提交的图片${businessType}批次。当前任务只负责在 Codex App 中新建或复用该软件项目的用户可见${businessType}任务，不得在当前任务领取队列或调用 image_gen。`,
    `软件项目编号：${JSON.stringify(projectId)}`,
    `返修批次编号：${JSON.stringify(batchId)}`,
    `图库任务标题：${JSON.stringify(workerTitles)}`,
    `独立任务目录名：${JSON.stringify(workerDirectoryName)}`,
    `软件脚本根：${JSON.stringify(softwareScriptsRoot)}`,
    `按 projectId + businessType(${input?.batchKind === 'derivation' ? 'derivation' : 'revision'}) + slot 持久化维护 threadId/hostId 和 ${concurrency} 个稳定任务身份；不要用用户可见标题作为复用条件。只复用同一身份的 projectless ${businessType}任务，或新建一个。不得进入外部 Codex 项目或创建 worktree。`,
    '把每个槽位对应的完整 KA_IMAGEGEN_WORKER_PAYLOAD 原样作为该任务的初始指令或后续消息发送；禁止删改或把多个槽位塞进同一个任务。',
    ...Array.from({ length: concurrency }, (_, index) => makeWorkerPayload({
      projectId,
      projectName,
      batchId,
      projectRoot,
      softwareScriptsRoot,
      resume: input?.resume === true,
      businessType,
      slot: index + 1,
      concurrency
    }))
  ].join('\n');
};
