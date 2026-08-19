import path from 'node:path';

import { Codex } from '@openai/codex-sdk';

import { createCodexSdkOptions } from './codex-sdk-options.mjs';

const MAX_PROMPT_CHARS = 120_000;

const safeLocalImage = (projectRoot, candidate, label) => {
  if (typeof candidate !== 'string' || !candidate) throw new Error(`${label}路径无效`);
  const root = path.resolve(projectRoot);
  const absolute = path.resolve(root, candidate);
  const offset = path.relative(root, absolute);
  if (!offset || offset === '..' || offset.startsWith(`..${path.sep}`) || path.isAbsolute(offset)) {
    throw new Error(`${label}越出项目边界`);
  }
  return absolute;
};

const schema = Object.freeze({
  type: 'object',
  properties: {
    submittedPrompt: { type: 'string' },
    source: { type: 'string', enum: ['historical_prompt', 'reconstructed_from_image'] },
    diff: { type: 'string' }
  },
  required: ['submittedPrompt', 'source', 'diff'],
  additionalProperties: false
});

const parsePreparedPrompt = (value) => {
  let parsed;
  try { parsed = JSON.parse(String(value ?? '')); } catch {
    throw new Error('SDK Prompt 重绘准备未返回结构化 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || typeof parsed.submittedPrompt !== 'string' || !parsed.submittedPrompt.trim()
    || parsed.submittedPrompt.length > MAX_PROMPT_CHARS
    || !['historical_prompt', 'reconstructed_from_image'].includes(parsed.source)
    || typeof parsed.diff !== 'string' || parsed.diff.length > 32_000) {
    throw new Error('SDK Prompt 重绘准备结果不符合合同');
  }
  return Object.freeze({
    submittedPrompt: parsed.submittedPrompt,
    source: parsed.source,
    diff: parsed.diff
  });
};

/**
 * The only semantic phase in a Prompt-redraw request.  It receives the
 * historical image as a local SDK image input for analysis, then returns a
 * frozen text request.  It never invokes ImageGen and never writes project
 * files; the queue store owns validation and persistence afterwards.
 */
export const createGalleryPromptRedrawPreparer = ({
  createCodex = () => new Codex(createCodexSdkOptions())
} = {}) => {
  if (typeof createCodex !== 'function') throw new TypeError('createCodex must be a function');
  return async ({ projectRoot, source, instruction, supplementaryReferences }) => {
    const codex = await createCodex();
    if (!codex || typeof codex.startThread !== 'function') throw new Error('Codex SDK 准备器不可用');
    const sourceImage = safeLocalImage(projectRoot, source?.sourcePath, '历史源图');
    const references = (supplementaryReferences ?? []).map((reference, index) => (
      safeLocalImage(projectRoot, reference?.sourcePath, `补充参考图 ${index + 1}`)
    ));
    if (references.length > 4) throw new Error('补充参考图超过上限');
    const thread = codex.startThread({
      workingDirectory: path.resolve(projectRoot),
      skipGitRepoCheck: true,
      sandboxMode: 'read-only',
      networkAccessEnabled: false,
      webSearchMode: 'disabled',
      approvalPolicy: 'never'
    });
    const text = [
      '你是受控的图库 Prompt 重绘准备 Agent。只做图片理解和最终 ImageGen Prompt 构筑；禁止执行命令、调用工具、读取文件、修改文件或调用 image_gen。',
      '第一张图片是历史源图：只用于理解当前画面，绝不能作为最终 ImageGen 的引用图。之后最多四张图片是补充参考图：它们既参与理解，也会被最终 ImageGen 直接引用。',
      '若历史实际 Prompt 可用，必须以它为文字底稿；若不可用，必须依据历史源图与返修意见重新构筑 Prompt，不能因缺少旧 Prompt 拒绝任务。',
      '返回的 submittedPrompt 必须是完整、可直接提交给 ImageGen 的最终文本。source 仅为 historical_prompt 或 reconstructed_from_image。diff 用简短中文说明相对文字底稿的调整；没有底稿时说明“根据图片重构”。',
      `历史实际 Prompt：${JSON.stringify(source?.prompt ?? '')}`,
      `历史 Prompt 来源：${JSON.stringify(source?.promptSource ?? 'unavailable')}`,
      `返修意见：${JSON.stringify(instruction)}`,
      `补充参考图数量：${references.length}`
    ].join('\n');
    const turn = await thread.run([
      { type: 'text', text },
      { type: 'local_image', path: sourceImage },
      ...references.map((reference) => ({ type: 'local_image', path: reference }))
    ], { outputSchema: schema });
    return parsePreparedPrompt(turn?.finalResponse);
  };
};
