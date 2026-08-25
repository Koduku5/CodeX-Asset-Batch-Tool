import { readFile } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { codexThreadRuntimeOptions } from '../codex-runtime-config.mjs';
import { analysisSdkSchema } from './contracts.mjs';
import { withClosedNativeSkillTaskBoundary } from './native-skill-task-boundary.mjs';
import { sanitizeAgentText, workerError } from './worker-errors.mjs';
import { classifyRuntimeError, safeEventMessage } from './worker-runtime.mjs';

const pathKey = (value) => process.platform === 'win32' ? value.toLowerCase() : value;
const CONTROLLED_AGENT_WORKING_DIRECTORY = fileURLToPath(new URL('.', import.meta.url));

const tokenCount = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;

const firstTokenCount = (...values) => {
  for (const value of values) {
    const count = tokenCount(value);
    if (count !== null) return count;
  }
  return null;
};

export const normalizeCodexTurnUsage = (usage) => Object.freeze({
  input_tokens: firstTokenCount(usage?.input_tokens, usage?.prompt_tokens),
  cached_input_tokens: firstTokenCount(
    usage?.cached_input_tokens,
    usage?.cached_tokens,
    usage?.input_tokens_details?.cached_tokens,
    usage?.prompt_tokens_details?.cached_tokens
  ),
  cache_write_input_tokens: firstTokenCount(
    usage?.cache_write_input_tokens,
    usage?.cache_write_tokens,
    usage?.input_tokens_details?.cache_write_tokens,
    usage?.prompt_tokens_details?.cache_write_tokens
  ),
  output_tokens: firstTokenCount(usage?.output_tokens, usage?.completion_tokens),
  reasoning_output_tokens: firstTokenCount(
    usage?.reasoning_output_tokens,
    usage?.reasoning_tokens,
    usage?.output_tokens_details?.reasoning_tokens,
    usage?.completion_tokens_details?.reasoning_tokens
  )
});

const splitPowerShellStatements = (body) => {
  const statements = [];
  let start = 0;
  let quoted = false;
  for (let index = 0; index < body.length; index += 1) {
    if (body[index] === "'") {
      if (quoted && body[index + 1] === "'") {
        index += 1;
      } else {
        quoted = !quoted;
      }
      continue;
    }
    if (!quoted && body[index] === ';') {
      const statement = body.slice(start, index).trim();
      if (!statement) return null;
      statements.push(statement);
      start = index + 1;
    }
  }
  if (quoted) return null;
  const finalStatement = body.slice(start).trim();
  if (!finalStatement) return null;
  statements.push(finalStatement);
  return statements;
};

const literalGetContentPath = (statement) => {
  const command = statement.match(/^Get-Content\s+(.+)$/iu);
  if (!command) return null;
  let remaining = command[1].trim();
  let raw = false;
  let encoding = false;
  let requestedPath = null;
  while (remaining) {
    let match = remaining.match(/^-Raw(?:\s+|$)/iu);
    if (match) {
      if (raw) return null;
      raw = true;
      remaining = remaining.slice(match[0].length).trimStart();
      continue;
    }
    match = remaining.match(/^-Encoding\s+UTF8(?:\s+|$)/iu);
    if (match) {
      if (encoding) return null;
      encoding = true;
      remaining = remaining.slice(match[0].length).trimStart();
      continue;
    }
    match = remaining.match(/^-LiteralPath\s+'((?:[^']|'')+)'(?:\s+|$)/iu);
    if (match) {
      if (requestedPath !== null) return null;
      requestedPath = match[1].replaceAll("''", "'");
      remaining = remaining.slice(match[0].length).trimStart();
      continue;
    }
    return null;
  }
  return raw && requestedPath !== null ? requestedPath : null;
};

const nativeSkillReadPath = (statement, workingDirectory, allowedPathsByKey) => {
  const literalPath = literalGetContentPath(statement);
  const literalPathMatch = literalPath === null ? null : [statement, literalPath];
  const positionalPathMatch = literalPathMatch ? null : statement.match(
    /^Get-Content\s+-Raw\s+'((?:[^']|'')+)'$/iu
  ) ?? statement.match(
    /^Get-Content\s+'((?:[^']|'')+)'\s+-Raw$/iu
  );
  const pathMatch = literalPathMatch ?? positionalPathMatch;
  if (!pathMatch) return null;
  const requestedPath = literalPathMatch ? literalPath : pathMatch[1].replaceAll("''", "'");
  // PowerShell treats these characters as wildcards for positional -Path.
  // LiteralPath remains safe because it disables wildcard expansion.
  if (positionalPathMatch && /[*?\[\]]/u.test(requestedPath)) return null;
  let requestedKey;
  try {
    requestedKey = pathKey(resolve(workingDirectory, requestedPath));
  } catch {
    return null;
  }
  return allowedPathsByKey.get(requestedKey) ?? null;
};

const nativeSkillReadPaths = (command, workingDirectory, allowedPathsByKey) => {
  const raw = typeof command === 'string' ? command.trim() : '';
  const wrapped = raw.match(
    /^(?:"[^"\r\n]*[\\/](?:pwsh|powershell)\.exe"|(?:pwsh|powershell)(?:\.exe)?)(?:\s+-(?:NoLogo|NoProfile|NonInteractive))*\s+-Command\s+"([^"\r\n]*)"$/iu
  );
  const body = wrapped?.[1] ?? raw;
  const statements = splitPowerShellStatements(body);
  if (!statements) return null;
  const allowedPaths = statements.map(
    (statement) => nativeSkillReadPath(statement, workingDirectory, allowedPathsByKey)
  );
  return allowedPaths.every(Boolean) ? allowedPaths : null;
};

export function createCodexThreadRunner({
  projectRoot,
  runtimeConfig,
  signal,
  retryLimit,
  abort,
  getAbortError,
  resetIdleTimer,
  emitProgress,
  cacheFirstPrompt = false,
  onUsage = null,
  onInput = null,
  onRetry = null
}) {
  if (typeof cacheFirstPrompt !== 'boolean'
    || (onUsage !== null && typeof onUsage !== 'function')
    || (onInput !== null && typeof onInput !== 'function')
    || (onRetry !== null && typeof onRetry !== 'function')) {
    throw new TypeError('cacheFirstPrompt must be a boolean and telemetry callbacks must be functions');
  }
  return async function runThread({
    codex, prompt, outputSchema, sandboxMode, strictClassification = false,
    strictVisualSpec = false, strictWorldOverview = false, strictAssetEngine = false,
    signal: operationSignal = signal,
    sdkOutputSchema = null,
    workingDirectory = CONTROLLED_AGENT_WORKING_DIRECTORY,
    localImagePaths = [],
    strictSkillReadPath = null,
    strictSkillReferencePaths = [],
    strictSkillLabel = null,
    strictSkillErrorPrefix = null,
    cacheFirstPrompt: operationCacheFirstPrompt = cacheFirstPrompt,
    onUsage: operationOnUsage = onUsage,
    onInput: operationOnInput = onInput,
    onRetry: operationOnRetry = onRetry
  }) {
    if (typeof operationCacheFirstPrompt !== 'boolean'
      || (operationOnUsage !== null && typeof operationOnUsage !== 'function')
      || (operationOnInput !== null && typeof operationOnInput !== 'function')
      || (operationOnRetry !== null && typeof operationOnRetry !== 'function')) {
      throw workerError(
        'INVALID_WORKER_INPUT',
        'Codex Prompt 缓存开关或 telemetry 回调无效'
      );
    }
    const strictTask = strictClassification || strictVisualSpec
      || strictWorldOverview || strictAssetEngine;
    if (strictAssetEngine && (!sdkOutputSchema || typeof sdkOutputSchema !== 'object'
      || Array.isArray(sdkOutputSchema))) {
      throw workerError('INVALID_WORKER_INPUT', '新资产引擎缺少已固定的 SDK 输出合同');
    }
    if (!Array.isArray(localImagePaths) || localImagePaths.length > 16
      || localImagePaths.some((imagePath) => {
        if (typeof imagePath !== 'string' || !isAbsolute(imagePath)) return true;
        const offset = relative(projectRoot, resolve(imagePath));
        return offset === '..' || offset.startsWith(`..${sep}`) || isAbsolute(offset);
      })) {
      throw workerError('INVALID_LOCAL_IMAGE_INPUT', 'Codex SDK 本地图片输入无效');
    }
    if (strictSkillReadPath !== null
      && (!strictTask || !isAbsolute(strictSkillReadPath))) {
      throw workerError('NATIVE_SKILL_UNAVAILABLE', '原生 Skill 只读路径无效');
    }
    if ((strictSkillLabel !== null
      && (strictSkillReadPath === null
        || typeof strictSkillLabel !== 'string' || strictSkillLabel.trim().length === 0))
      || (strictSkillErrorPrefix !== null
        && (strictSkillReadPath === null
          || typeof strictSkillErrorPrefix !== 'string'
          || !/^[A-Z][A-Z0-9_]*$/u.test(strictSkillErrorPrefix)))) {
      throw workerError('NATIVE_SKILL_UNAVAILABLE', '原生 Skill 门禁标识无效');
    }
    const nativeSkillLabel = strictSkillLabel?.trim()
      || (strictVisualSpec ? '资产视觉规格'
        : strictWorldOverview ? '世界观总览汇总' : '单集候选提取');
    const nativeSkillErrorPrefix = strictSkillErrorPrefix
      || (strictVisualSpec ? 'VISUAL_SPECS_SKILL'
        : strictWorldOverview ? 'WORLD_OVERVIEW_SKILL' : 'EPISODE_SKILL');
    if (!Array.isArray(strictSkillReferencePaths)
      || strictSkillReferencePaths.some((referencePath) => !isAbsolute(referencePath))
      || (strictSkillReadPath === null && strictSkillReferencePaths.length > 0)) {
      throw workerError('NATIVE_SKILL_UNAVAILABLE', '原生 Skill reference 只读路径无效');
    }
    const strictSkillRoot = strictSkillReadPath === null ? null : resolve(strictSkillReadPath, '..');
    const strictSkillReferencesRoot = strictSkillRoot === null
      ? null : pathKey(resolve(strictSkillRoot, 'references'));
    if (strictSkillReferencePaths.some(
      (referencePath) => pathKey(resolve(referencePath, '..')) !== strictSkillReferencesRoot
    )) {
      throw workerError('NATIVE_SKILL_UNAVAILABLE', '原生 Skill reference 必须位于该 Skill 的 references 目录');
    }
    const strictSkillAllowedPaths = strictSkillReadPath === null
      ? [] : [strictSkillReadPath, ...strictSkillReferencePaths].map((allowedPath) => resolve(allowedPath));
    const strictSkillAllowedPathsByKey = new Map(
      strictSkillAllowedPaths.map((allowedPath) => [pathKey(allowedPath), allowedPath])
    );
    if (strictSkillAllowedPathsByKey.size !== strictSkillAllowedPaths.length) {
      throw workerError('NATIVE_SKILL_UNAVAILABLE', '原生 Skill 只读路径不得重复');
    }
    const strictSkillEntryKey = strictSkillReadPath === null
      ? null : pathKey(resolve(strictSkillReadPath));
    const strictSkillReferenceKeys = strictSkillReferencePaths.map(
      (referencePath) => pathKey(resolve(referencePath))
    );
    let nativeSkillResources = [];
    if (strictSkillReadPath) {
      try {
        nativeSkillResources = await Promise.all(strictSkillAllowedPaths.map(async (resourcePath, index) => ({
          name: index === 0 ? 'SKILL.md' : `references/${basename(resourcePath)}`,
          content: await readFile(resourcePath, 'utf8')
        })));
      } catch (error) {
        throw workerError(
          `${nativeSkillErrorPrefix}_READ_FAILED`,
          `${nativeSkillLabel}原生 Skill 资源装填失败`,
          error
        );
      }
    }
    const effectiveAbortError = () => getAbortError()
      ?? (operationSignal?.aborted ? operationSignal.reason ?? new Error('aborted') : null);
    if (effectiveAbortError()) throw effectiveAbortError();
    let thread;
    try {
      thread = codex.startThread({
        workingDirectory,
        skipGitRepoCheck: true,
        sandboxMode,
        networkAccessEnabled: false,
        webSearchMode: 'disabled',
        approvalPolicy: 'never',
        ...codexThreadRuntimeOptions(runtimeConfig ?? { model: null, reasoningEffort: null })
      });
    } catch (error) {
      throw classifyRuntimeError(error);
    }
    if (!thread || typeof thread.runStreamed !== 'function') {
      throw workerError('CODEX_SDK_UNAVAILABLE', 'Codex SDK thread 不可用');
    }
    let streamed;
    try {
      const effectivePrompt = strictSkillReadPath
        ? withClosedNativeSkillTaskBoundary(prompt, {
          skillId: basename(strictSkillRoot),
          resources: nativeSkillResources,
          cacheFirstPrompt: operationCacheFirstPrompt
        })
        : prompt;
      if (operationOnInput) {
        await operationOnInput(Object.freeze({
          dynamicPromptUtf8Bytes: Buffer.byteLength(prompt, 'utf8'),
          effectivePromptUtf8Bytes: Buffer.byteLength(effectivePrompt, 'utf8'),
          cacheFirstPrompt: operationCacheFirstPrompt
        }));
      }
      const sdkInput = localImagePaths.length ? [
        { type: 'text', text: effectivePrompt },
        ...localImagePaths.map((imagePath) => ({ type: 'local_image', path: imagePath }))
      ] : effectivePrompt;
      streamed = await thread.runStreamed(sdkInput, {
        outputSchema: strictAssetEngine ? sdkOutputSchema
          : strictVisualSpec || strictWorldOverview ? analysisSdkSchema(outputSchema)
            : outputSchema,
        signal: operationSignal
      });
    } catch (error) {
      throw classifyRuntimeError(error);
    }
    if (effectiveAbortError()) throw effectiveAbortError();
    if (!streamed?.events || typeof streamed.events[Symbol.asyncIterator] !== 'function') {
      throw workerError('CODEX_SDK_UNAVAILABLE', 'Codex SDK 未返回事件流');
    }
    let finalMessage = '';
    let turnCompleted = false;
    let lastStreamError = '';
    let lastItemError = '';
    let networkRetryCount = 0;
    let turnUsage = normalizeCodexTurnUsage(null);
    const nativeSkillReadsCompleted = new Set(strictSkillAllowedPathsByKey.keys());
    const allNativeSkillReadsCompleted = () => strictSkillAllowedPathsByKey.size > 0
      && nativeSkillReadsCompleted.size === strictSkillAllowedPathsByKey.size;
    try {
      for await (const event of streamed.events) {
        if (effectiveAbortError()) throw effectiveAbortError();
        if (event?.type === 'error') {
          lastStreamError = String(event.message || 'Codex stream failed');
          const classified = classifyRuntimeError(new Error(lastStreamError));
          // Let the adaptive phase pool own 429 retry/backoff and concurrency.
          // Aborting the shared controller here would cancel unrelated episodes.
          if (classified.code === 'CODEX_RATE_LIMITED') throw classified;
          networkRetryCount += 1;
          await operationOnRetry?.(Object.freeze({
            scope: 'stream',
            attempt: networkRetryCount,
            reason: 'CODEX_STREAM_ERROR'
          }));
          if (networkRetryCount >= retryLimit) {
            abort(
              'CODEX_NETWORK_RETRY_EXHAUSTED',
              `Codex 网络重试已达到 ${retryLimit} 次上限，任务已停止，可从当前进度继续`
            );
            throw effectiveAbortError();
          }
          emitProgress(`Codex Agent 连接短暂中断，正在自动重试（${networkRetryCount}/${retryLimit}）`);
          continue;
        }
        resetIdleTimer();
        if (event?.type === 'reasoning' || event?.item?.type === 'reasoning') continue;
        if (event?.type === 'item.completed' && event.item?.type === 'agent_message') {
          if (strictSkillReadPath && !allNativeSkillReadsCompleted()) continue;
          finalMessage = event.item.text;
          continue;
        }
        if ((strictClassification || strictVisualSpec || strictWorldOverview || strictAssetEngine)
          && event?.item?.type === 'file_change') {
          throw workerError(
            strictClassification ? 'CLASSIFICATION_WRITE_ATTEMPT'
              : strictVisualSpec ? 'VISUAL_SPECS_WRITE_ATTEMPT'
                : strictWorldOverview ? 'WORLD_OVERVIEW_WRITE_ATTEMPT'
                  : 'COREFERENCE_WRITE_ATTEMPT',
            strictClassification ? '提示词分支分类 Agent 不允许直接修改项目文件'
              : strictVisualSpec ? '资产视觉规格 Agent 不允许直接修改项目文件'
                : strictWorldOverview ? '世界观总览 Agent 不允许直接修改项目文件'
                  : `${nativeSkillLabel} Agent 不允许直接修改项目文件`
          );
        }
        if ((strictClassification || strictVisualSpec || strictWorldOverview || strictAssetEngine)
          && (event?.item?.type === 'mcp_tool_call' || event?.item?.type === 'web_search')) {
          throw workerError(
            strictClassification ? 'CLASSIFICATION_TOOL_ATTEMPT'
              : strictVisualSpec ? 'VISUAL_SPECS_TOOL_ATTEMPT'
                : strictWorldOverview ? 'WORLD_OVERVIEW_TOOL_ATTEMPT'
                  : 'COREFERENCE_TOOL_ATTEMPT',
            strictClassification ? '提示词分支分类 Agent 不允许调用外部工具'
              : strictVisualSpec ? '资产视觉规格 Agent 不允许调用外部工具'
                : strictWorldOverview ? '世界观总览 Agent 不允许调用外部工具'
                  : `${nativeSkillLabel} Agent 不允许调用外部工具`
          );
        }
        if ((strictAssetEngine || strictVisualSpec || strictWorldOverview)
          && event?.item?.type === 'command_execution') {
          const allowedSkillPaths = strictSkillReadPath
            ? nativeSkillReadPaths(
              event.item.command, workingDirectory, strictSkillAllowedPathsByKey
            )
            : null;
          if (!allowedSkillPaths) {
            throw workerError(
              strictSkillReadPath
                ? `${nativeSkillErrorPrefix}_COMMAND_ATTEMPT`
                : strictWorldOverview ? 'WORLD_OVERVIEW_COMMAND_ATTEMPT'
                  : strictVisualSpec ? 'VISUAL_SPECS_COMMAND_ATTEMPT'
                    : 'COREFERENCE_COMMAND_ATTEMPT',
              strictSkillReadPath
                ? `${nativeSkillLabel} Agent 只能读取指定原生 Skill 资源`
                : strictWorldOverview ? '世界观总览 Agent 不允许执行命令'
                  : strictVisualSpec ? '资产视觉规格 Agent 不允许执行命令'
                    : '身份与视觉形态消解 Agent 不允许执行命令'
            );
          }
          if (event.item.status === 'failed') {
            throw workerError(
              `${nativeSkillErrorPrefix}_READ_FAILED`,
              `${nativeSkillLabel} Agent 读取指定原生 Skill 资源失败`
            );
          }
          if (event.item.status === 'completed') {
            for (const allowedSkillPath of allowedSkillPaths) {
              nativeSkillReadsCompleted.add(pathKey(allowedSkillPath));
            }
          }
          continue;
        }
        if (strictWorldOverview && event?.item?.type === 'error') {
          lastItemError = sanitizeAgentText(event.item.message, projectRoot).slice(0, 240)
            || 'SDK 报告了未提供详情的非致命提示';
          emitProgress(`Codex Agent 非致命提示：${lastItemError}`);
          continue;
        }
        if (
          strictClassification
          && event?.item?.type === 'command_execution'
          && /(?:get_next_image_job|update_image_progress|build_image_queue|image[_ -]?gen)/iu.test(event.item.command || '')
        ) {
          throw workerError('CLASSIFICATION_COMMAND_REJECTED', '提示词分支分类 Agent 尝试执行受保护的生产命令');
        }
        if (event?.type === 'turn.failed') {
          throw new Error(event.error?.message || 'Codex turn failed');
        }
        if (event?.type === 'turn.completed') {
          turnCompleted = true;
          turnUsage = normalizeCodexTurnUsage(event.usage);
        }
        emitProgress(safeEventMessage(event));
      }
    } catch (error) {
      if (effectiveAbortError()) throw effectiveAbortError();
      throw classifyRuntimeError(error);
    }
    if (!turnCompleted) {
      if (lastStreamError) throw classifyRuntimeError(new Error(lastStreamError));
      throw workerError('CODEX_AGENT_FAILED', 'Codex Agent 未正常结束');
    }
    if (strictSkillReadPath && !nativeSkillReadsCompleted.has(strictSkillEntryKey)) {
      throw workerError(
        `${nativeSkillErrorPrefix}_NOT_READ`,
        `${nativeSkillLabel} Agent 未读取指定原生 Skill`
      );
    }
    if (strictSkillReferenceKeys.some((referenceKey) => !nativeSkillReadsCompleted.has(referenceKey))) {
      throw workerError(
        `${nativeSkillErrorPrefix}_REFERENCE_NOT_READ`,
        `${nativeSkillLabel} Agent 未完整读取指定 Skill references`
      );
    }
    if (!finalMessage && strictWorldOverview && lastItemError) {
      throw workerError('WORLD_OVERVIEW_AGENT_ERROR', `世界观总览未返回完成回执：${lastItemError}`);
    }
    if (operationOnUsage) await operationOnUsage(turnUsage);
    return finalMessage;
  };
}
