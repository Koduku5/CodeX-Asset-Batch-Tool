import { Codex } from '@openai/codex-sdk';
import { createCodexSdkOptions } from '../codex-sdk-options.mjs';
import { PromptBranchSdkError } from './input-contract.mjs';

// This SDK client is exclusive to semantic preparation; ImageGen has its own
// App Server client. Never inherit user-installed tools into a filling task.
export const createPromptBranchSdkClient = (base = createCodexSdkOptions()) => new Codex({
  ...base,
  config: {
    ...base.config,
    project_doc_max_bytes: 0,
    features: {
      ...base.config?.features,
      shell_tool: false, unified_exec: false, apps: false, plugins: false,
      multi_agent: false, image_generation: false, view_image: false,
      browser_use: false, computer_use: false, in_app_browser: false,
      goals: false, sleep_tool: false, skill_search: false,
      workspace_dependencies: false, hooks: false,
      code_mode: false, code_mode_host: false,
      skip_host_skill_discovery: true, unbounded_connection_retries: false
    }
  },
  configOverrides: [...(base.configOverrides ?? []), 'mcp_servers={}']
});

export const classificationAborted = (signal) => new PromptBranchSdkError(
  'CODEX_CLASSIFICATION_ABORTED', '提示词判断与装填已取消', { cause: signal?.reason }
);

const failure = (code, message, cause) => new PromptBranchSdkError(code, message, { cause });
const SAFE_ITEMS = new Set(['agent_message', 'reasoning', 'error']);

export async function runPromptBranchSdkAttempt({
  codex, input, outputContract, workingDirectory, runtimeOptions = {}, signal,
  attemptTimeoutMs = null
}) {
  if (signal?.aborted) throw classificationAborted(signal);
  const controller = new AbortController();
  const abort = () => controller.abort(classificationAborted(signal));
  signal?.addEventListener('abort', abort, { once: true });
  const timer = attemptTimeoutMs === null ? null : setTimeout(() => controller.abort(failure(
    'CODEX_CLASSIFICATION_TURN_TIMEOUT', '提示词判断与装填超时，已取消当前请求'
  )), attemptTimeoutMs);
  let threadId = null;
  let outputItemId = null;
  let finalText = null;
  let completed = false;
  let streamError = null;
  let usage = null;
  try {
    const thread = codex.startThread({
      ...runtimeOptions, workingDirectory, threadSource: 'exec',
      skipGitRepoCheck: true, sandboxMode: 'read-only',
      networkAccessEnabled: false, webSearchMode: 'disabled', approvalPolicy: 'never'
    });
    const { events } = await thread.runStreamed(input, {
      outputSchema: outputContract.schema, signal: controller.signal
    });
    // Consume through process exit, not merely the first JSON message. The
    // SDK owns child-process termination and iterator cleanup on abort/error.
    for await (const event of events) {
      if (controller.signal.aborted) throw controller.signal.reason;
      if (completed) throw failure('CODEX_CLASSIFICATION_INVALID_STREAM', '完成后收到额外 SDK 事件');
      if (event.type === 'thread.started') threadId = event.thread_id;
      if (event.type === 'error') streamError = event.message;
      if (event.item && !SAFE_ITEMS.has(event.item.type)) {
        const error = failure('CODEX_CLASSIFICATION_TOOL_ATTEMPT', '提示词装填任务尝试调用工具，结果未采用');
        error.retryableToolViolation = true;
        controller.abort(error);
        throw error;
      }
      if (event.type === 'item.completed' && event.item?.type === 'agent_message') {
        if (finalText !== null) throw failure('INVALID_CLASSIFICATION_RESULT', '提示词装填返回多个结果');
        finalText = event.item.text;
        outputItemId = event.item.id;
      }
      if (event.type === 'turn.failed') throw failure(
        'CODEX_CLASSIFICATION_TURN_NOT_COMPLETED', '提示词判断与装填未完成', event.error
      );
      if (event.type === 'turn.completed') {
        completed = true;
        usage = event.usage ?? null;
      }
    }
    if (controller.signal.aborted) throw controller.signal.reason;
    if (!completed) throw failure(
      'CODEX_CLASSIFICATION_TURN_NOT_COMPLETED', '提示词装填事件流未正常结束', streamError
    );
    if (typeof finalText !== 'string' || !finalText.trim()) throw failure(
      'INVALID_CLASSIFICATION_RESULT', '提示词装填没有返回结构化结果'
    );
    let value;
    try { value = JSON.parse(finalText); } catch (cause) {
      throw failure('INVALID_CLASSIFICATION_RESULT', '提示词装填结果不是有效 JSON', cause);
    }
    return { value: outputContract.restore(value), threadId, outputItemId, usage };
  } catch (error) {
    const aborted = controller.signal.aborted ? controller.signal.reason : null;
    controller.abort(error);
    if (aborted) throw aborted;
    if (error instanceof PromptBranchSdkError || error?.code === 'INVALID_CLASSIFICATION_RESULT') throw error;
    throw failure('CODEX_CLASSIFICATION_SDK_FAILED', '提示词判断与装填调用失败，可重试未完成项', error);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}
