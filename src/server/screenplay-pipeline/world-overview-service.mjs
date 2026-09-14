import Ajv2020 from 'ajv/dist/2020.js';
import { assertLegacyProductionEntryAllowed } from './legacy-production-entry-guard.mjs';

import { fail } from './contracts.mjs';
import { IdentitySealStore } from './identity-seal-store.mjs';
import {
  WORLD_OVERVIEW_TEMPLATE_REVISION,
  assertWorldCapacityMeasurement,
  assertWorldModelCapability,
  worldIdentifierIsValid,
  worldOverviewInputFingerprint,
  worldOverviewOutputSchema
} from './world-overview-contracts.mjs';
import { WorldOverviewStore } from './world-overview-store.mjs';

const assertInvocationIntact = (invocation, expectedFingerprint) => {
  let actualFingerprint;
  try {
    actualFingerprint = worldOverviewInputFingerprint({
      sourceFingerprint: invocation.sourceFingerprint,
      sealReference: invocation.sealReference,
      model: invocation.model,
      capabilityFingerprint: invocation.capabilityFingerprint,
      prompt: invocation.prompt,
      taskData: invocation.taskData,
      outputSchema: invocation.outputSchema
    });
  } catch (error) {
    fail('WORLD_OVERVIEW_INVOCATION_TAMPERED', '世界观 invocation 已被 Agent 端口篡改', error);
  }
  if (actualFingerprint !== expectedFingerprint) {
    fail('WORLD_OVERVIEW_INVOCATION_TAMPERED', '世界观完整正文或 schema 绑定在调用期间发生变化');
  }
};

const worldInvocationEnvelope = (binding, taskData, outputSchema) => ({
  operationId: binding.operationId,
  attempt: binding.attempt,
  threadMode: binding.threadMode,
  model: binding.model,
  capabilityFingerprint: binding.capabilityFingerprint,
  contextWindowTokens: binding.capacity.contextWindowTokens,
  outputReservationTokens: binding.capacity.outputReservationTokens,
  inputTokensUpperBound: binding.capacity.inputTokensUpperBound,
  sourceFingerprint: binding.sourceFingerprint,
  sealReference: binding.sourceSeal,
  templateRevision: binding.templateRevision,
  inputFingerprint: binding.inputFingerprint,
  prompt: binding.prompt,
  taskData: structuredClone(taskData),
  outputSchema: structuredClone(outputSchema)
});

const trustedWorldResponse = (response, expectedThreadMode) => {
  const responseIsRecord = response !== null && typeof response === 'object'
    && !Array.isArray(response);
  const prototype = responseIsRecord ? Object.getPrototypeOf(response) : undefined;
  const descriptors = responseIsRecord ? Object.getOwnPropertyDescriptors(response) : {};
  const status = descriptors.status?.value;
  const terminal = ['completed', 'failed', 'blocked', 'cancelled', 'incomplete'].includes(status);
  const baseKeys = terminal
    ? ['output', 'status', 'threadId', 'toolCalls', 'turnId']
    : ['status', 'threadId', 'turnId'];
  const echoedKeys = [...baseKeys, 'threadMode'].sort();
  const keys = Object.keys(descriptors).sort();
  const keysMatch = keys.join('\0') === baseKeys.join('\0')
    || keys.join('\0') === echoedKeys.join('\0');
  const ownDataProperties = keys.every((key) => (
    Object.hasOwn(descriptors[key], 'value')
    && descriptors[key].get === undefined
    && descriptors[key].set === undefined
  ));
  if (!responseIsRecord || (prototype !== Object.prototype && prototype !== null)
    || !keysMatch || !ownDataProperties
    || expectedThreadMode !== 'new_thread'
    || (Object.hasOwn(descriptors, 'threadMode')
      && descriptors.threadMode.value !== expectedThreadMode)) {
    fail('WORLD_OVERVIEW_AGENT_RESPONSE_INVALID',
      '世界观 Agent response 必须是仅含可信自有数据字段的普通对象');
  }
  return Object.freeze({
    ...Object.fromEntries(baseKeys.map((key) => [key, descriptors[key].value])),
    threadMode: expectedThreadMode
  });
};

const canonicalResult = ({ response, invocation, outputSchema }) => {
  if (invocation === null) {
    if (response.status === 'failed' && response.threadId === null && response.turnId === null) {
      fail('WORLD_OVERVIEW_TURN_NOT_COMPLETED', '世界观请求未开始执行');
    }
    fail('WORLD_OVERVIEW_INVOCATION_IDENTITY_CONFLICT', '未启动的世界观请求不能提交结果');
  }
  if (response?.threadId !== invocation.threadId
    || response?.turnId !== invocation.turnId
    || response?.threadMode !== invocation.threadMode
    || response?.threadMode !== 'new_thread') {
    fail('WORLD_OVERVIEW_INVOCATION_IDENTITY_CONFLICT', '世界观响应不属于已持久化 exact thread/turn');
  }
  if (!['completed', 'failed', 'blocked', 'cancelled', 'incomplete'].includes(response.status)) {
    fail('WORLD_OVERVIEW_INVOCATION_OUTCOME_UNKNOWN',
      '世界观 turn 尚无可信终态，必须对账 exact thread/turn，禁止启动重试');
  }
  if (response.status !== 'completed') {
    fail('WORLD_OVERVIEW_TURN_NOT_COMPLETED', 'blocked、cancelled 或 incomplete 世界观 turn 不得提交');
  }
  if (!Array.isArray(response.toolCalls) || response.toolCalls.length > 0) {
    fail('WORLD_OVERVIEW_AGENT_TOOL_CALL_REJECTED', '世界观 Agent 不得调用工具');
  }
  const outputIsRecord = response.output !== null && typeof response.output === 'object'
    && !Array.isArray(response.output);
  const outputPrototype = outputIsRecord ? Object.getPrototypeOf(response.output) : undefined;
  if (!outputIsRecord || (outputPrototype !== Object.prototype && outputPrototype !== null)
    || Object.keys(response.output).sort().join('\0') !== 'content\0genre') {
    fail('WORLD_OVERVIEW_AGENT_OUTPUT_INVALID', '世界观 Agent 输出必须是仅含自有字段的普通 JSON 对象');
  }
  const validate = new Ajv2020({
    allErrors: true, coerceTypes: false, useDefaults: false, removeAdditional: false,
    ownProperties: true, strict: true
  }).compile(outputSchema);
  if (!validate(response.output)) {
    fail('WORLD_OVERVIEW_AGENT_OUTPUT_INVALID', '世界观 Agent 输出不符合严格 schema');
  }
  return Object.freeze({
    genre: response.output.genre.trim(),
    content: response.output.content.replace(/\r\n?/gu, '\n').trim()
  });
};

export const generateWorldOverview = async ({
  projectRoot,
  document,
  operationId,
  readWorldPrompt,
  worldTargetModel,
  resolveWorldModelCapability,
  measureWorldInvocation,
  runWorldTurn,
  reconcileWorldOperation,
  reconcileWorldTurn,
  generationTarget = null,
  authorizeNewWork = async (operation) => (
    typeof operation === 'function' ? operation() : undefined
  ),
  authorizeCompletion = async () => {},
  commit = async (operation) => {
    await authorizeCompletion();
    return operation();
  },
  worldMaybeFault
}) => {
  if (typeof operationId !== 'string' || !operationId.trim()) {
    fail('INVALID_OPERATION_ID', '世界观 operationId 格式无效');
  }
  if (!generationTarget) await assertLegacyProductionEntryAllowed(projectRoot);
  // The workbench supplies an immutable generation basis and an isolated store.
  // It does not publish an identity seal or make the review draft read-only.
  const seal = generationTarget?.approved ?? await new IdentitySealStore(projectRoot).readCurrent();
  if (seal === null) {
    fail('WORLD_OVERVIEW_IDENTITY_NOT_SEALED', '全部归并与人工审核封存正式 ID 后才能生成世界观');
  }
  if (generationTarget && (seal.sourceFingerprint !== document.sourceFingerprint
    || !generationTarget.store || !Array.isArray(seal.assets) || !Array.isArray(seal.occurrenceFacts))) {
    fail('WORLD_OVERVIEW_SOURCE_MISMATCH', '制作内容生成基准不属于当前剧本');
  }
  const sourceSeal = Object.freeze({ sealId: seal.sealId, sealHash: seal.sealHash });
  const store = generationTarget?.store ?? new WorldOverviewStore(projectRoot, { maybeFault: worldMaybeFault });
  const attemptLimit = generationTarget?.attemptLimit ?? 6;
  if (![5, 6].includes(attemptLimit)) throw new TypeError('世界观执行预算必须是首次六次或用户继续五次');
  const committed = await store.readForOperation({
    operationId,
    sourceFingerprint: document.sourceFingerprint,
    sourceSeal,
    model: worldTargetModel
  });
  if (committed !== null) {
    if (committed.operationId !== operationId) {
      fail('WORLD_OVERVIEW_ALREADY_COMMITTED', '世界观已经由其他 operation 提交');
    }
    if (committed.sourceFingerprint !== document.sourceFingerprint
      || !Object.is(committed.model, worldTargetModel)
      || committed.sourceSeal.sealId !== sourceSeal.sealId
      || committed.sourceSeal.sealHash !== sourceSeal.sealHash) {
      fail('WORLD_OVERVIEW_OPERATION_CONFLICT', '世界观 operationId 已绑定其他来源或目标模型');
    }
    return Object.freeze({ genre: committed.genre, content: committed.content });
  }
  const retired = await store.readTerminalForOperation({
    operationId,
    sourceFingerprint: document.sourceFingerprint,
    sourceSeal,
    model: worldTargetModel
  });
  if (retired !== null) {
    fail(retired.errorCode,
      `世界观 operation 已以 ${retired.status} 可信终态结束，不得重复调用 Agent`);
  }
  if (typeof worldTargetModel !== 'string' || !worldTargetModel.trim()) {
    fail('WORLD_OVERVIEW_MODEL_CAPABILITY_UNVERIFIED', '世界观目标模型运行配置缺失');
  }
  if (typeof readWorldPrompt !== 'function') {
    fail('WORLD_OVERVIEW_AGENT_UNAVAILABLE', '世界观提示资源端口尚未配置');
  }
  // The seal is validated and fingerprint-bound separately. Sending the complete
  // approved queue here duplicated every asset and occurrence into a world turn
  // whose prompt only consumes the screenplay, exhausting the model context on
  // large projects before either world or production-note work could start.
  const taskData = Object.freeze({ normalizedScreenplay: document.normalizedText });
  const outputSchema = worldOverviewOutputSchema();
  const sealReference = sourceSeal;
  const resolveVerifiedCapability = async () => {
    if (typeof resolveWorldModelCapability !== 'function') {
      fail('WORLD_OVERVIEW_AGENT_UNAVAILABLE', '世界观模型能力端口尚未配置');
    }
    let rawCapability;
    try {
      rawCapability = await resolveWorldModelCapability(Object.freeze({ model: worldTargetModel }));
    } catch (error) {
      fail('WORLD_OVERVIEW_MODEL_CAPABILITY_UNVERIFIED',
        '无法读取实际目标模型的可验证容量合同', error);
    }
    const capability = assertWorldModelCapability(rawCapability);
    if (capability.model !== worldTargetModel) {
      fail('WORLD_OVERVIEW_MODEL_CAPABILITY_MISMATCH', '模型能力合同不属于实际目标模型');
    }
    return capability;
  };
  const prepareAttempt = async (attempt) => {
    if (typeof measureWorldInvocation !== 'function' || typeof runWorldTurn !== 'function') {
      fail('WORLD_OVERVIEW_AGENT_UNAVAILABLE', '世界观 Agent 与模型容量端口尚未配置');
    }
    const prompt = await readWorldPrompt();
    const capability = await resolveVerifiedCapability();
    let rawMeasurement;
    try {
      rawMeasurement = await measureWorldInvocation(Object.freeze({
        model: capability.model,
        capabilityFingerprint: capability.capabilityFingerprint,
        prompt,
        taskData: structuredClone(taskData),
        outputSchema: structuredClone(outputSchema)
      }));
    } catch (error) {
      fail('WORLD_OVERVIEW_CAPACITY_UNCERTAIN',
        '无法证明完整世界观调用的 token 上界', error);
    }
    const measurement = assertWorldCapacityMeasurement(rawMeasurement, capability);
    const inputFingerprint = worldOverviewInputFingerprint({
      sourceFingerprint: document.sourceFingerprint,
      sealReference,
      model: capability.model,
      capabilityFingerprint: capability.capabilityFingerprint,
      prompt,
      taskData,
      outputSchema
    });
    return {
      operationId,
      attempt,
      threadMode: 'new_thread',
      sourceFingerprint: document.sourceFingerprint,
      sourceSeal: sealReference,
      templateRevision: WORLD_OVERVIEW_TEMPLATE_REVISION,
      model: capability.model,
      capabilityFingerprint: capability.capabilityFingerprint,
      capacity: {
        contextWindowTokens: capability.contextWindowTokens,
        outputReservationTokens: capability.outputReservationTokens,
        inputTokensUpperBound: measurement.inputTokensUpperBound
      },
      inputFingerprint,
      prompt
    };
  };
  let transaction = await store.readPending({
    operationId,
    sourceFingerprint: document.sourceFingerprint,
    sourceSeal: sealReference,
    model: worldTargetModel
  });
  let response;
  const runBoundTurn = async (binding) => {
    if (typeof runWorldTurn !== 'function') {
      fail('WORLD_OVERVIEW_AGENT_UNAVAILABLE', '世界观 Agent turn 端口尚未配置');
    }
    await authorizeNewWork();
    let activeTransaction = binding;
    let registeredIdentity = null;
    const recordInvocationIdentity = async (identity) => {
      if (!worldIdentifierIsValid(identity?.threadId) || !worldIdentifierIsValid(identity?.turnId)) {
        fail('WORLD_OVERVIEW_INVOCATION_IDENTITY_INVALID', '世界观调用缺少 exact thread/turn');
      }
      if (identity.threadMode !== 'new_thread') {
        fail('WORLD_OVERVIEW_THREAD_NOT_CREATED', '世界观每次 attempt 必须由 Agent 端口证明创建新 thread');
      }
      if (registeredIdentity && (registeredIdentity.threadId !== identity.threadId
        || registeredIdentity.turnId !== identity.turnId)) {
        fail('WORLD_OVERVIEW_INVOCATION_IDENTITY_CONFLICT', '世界观调用 identity 不能重新绑定');
      }
      const exactIdentity = Object.freeze({
        threadId: identity.threadId,
        turnId: identity.turnId,
        threadMode: identity.threadMode
      });
      activeTransaction = await commit(() => store.recordInvocation(binding, exactIdentity));
      registeredIdentity ??= exactIdentity;
    };
    const agentInvocation = Object.freeze({
      ...worldInvocationEnvelope(binding, taskData, outputSchema),
      recordInvocationIdentity
    });
    let turnResponse;
    let terminalError = null;
    try {
      turnResponse = await runWorldTurn(agentInvocation);
    } catch (error) {
      assertInvocationIntact(agentInvocation, binding.inputFingerprint);
      if (error.outcomeUnknown === false && registeredIdentity === null) {
        activeTransaction = await commit(() => store.recordDispatchRejection(binding, {
          code: worldIdentifierIsValid(error.code) ? error.code : 'WORLD_OVERVIEW_DISPATCH_REJECTED',
          message: String(error.message ?? '世界观请求被拒绝').slice(0, 512)
        }));
        return { transaction: activeTransaction, terminalError: error,
          response: { status: 'failed', threadId: null, turnId: null, threadMode: 'new_thread', output: null, toolCalls: [] } };
      }
      const knownTerminal = error?.outcomeUnknown === false
        && registeredIdentity !== null
        && error.threadId === registeredIdentity.threadId
        && error.turnId === registeredIdentity.turnId;
      if (!knownTerminal) throw error;
      terminalError = error;
      turnResponse = {
        status: 'failed',
        threadId: registeredIdentity.threadId,
        turnId: registeredIdentity.turnId,
        threadMode: registeredIdentity.threadMode,
        output: null,
        toolCalls: []
      };
    }
    assertInvocationIntact(agentInvocation, binding.inputFingerprint);
    if (!registeredIdentity) {
      fail('WORLD_OVERVIEW_INVOCATION_IDENTITY_NOT_PERSISTED',
        '世界观 turn 返回前未持久化 exact thread/turn');
    }
    return { response: turnResponse, transaction: activeTransaction, terminalError };
  };
  let terminalError = null;
  if (transaction !== null) {
    const recoveredFingerprint = worldOverviewInputFingerprint({
      sourceFingerprint: document.sourceFingerprint,
      sealReference,
      model: transaction.model,
      capabilityFingerprint: transaction.capabilityFingerprint,
      prompt: transaction.prompt,
      taskData,
      outputSchema
    });
    if (recoveredFingerprint !== transaction.inputFingerprint) {
      fail('WORLD_OVERVIEW_OPERATION_CONFLICT', '活动世界观 transaction 不属于完整当前剧本 invocation');
    }
    if (transaction.phase === 'rejected') {
      terminalError = Object.assign(new Error(transaction.rejection.message), { code: transaction.rejection.code, outcomeUnknown: false });
      response = { status: 'failed', threadId: null, turnId: null, threadMode: 'new_thread', output: null, toolCalls: [] };
    }
    if (transaction.phase === 'dispatching') {
      if (typeof reconcileWorldOperation !== 'function') {
        fail('WORLD_OVERVIEW_RECONCILIATION_UNAVAILABLE',
          'dispatching 世界观 operation 必须通过 App Server ledger 对账');
      }
      const operationInvocation = Object.freeze(
        worldInvocationEnvelope(transaction, taskData, outputSchema)
      );
      const operationState = await reconcileWorldOperation(operationInvocation);
      assertInvocationIntact(operationInvocation, transaction.inputFingerprint);
      const operationKeys = operationState && typeof operationState === 'object'
        && !Array.isArray(operationState) ? Object.keys(operationState).sort().join('\0') : '';
      if (operationState?.status === 'not_started' && operationKeys === 'status') {
        const refreshed = await prepareAttempt(transaction.attempt);
        transaction = await commit(() => (
          store.replaceUnstartedDispatch(transaction, refreshed)
        ));
        ({ response, transaction, terminalError } = await runBoundTurn(transaction));
      } else if (operationState?.status === 'started'
        && operationState.threadMode !== 'new_thread') {
        fail('WORLD_OVERVIEW_THREAD_NOT_CREATED',
          'App Server ledger 未证明世界观 attempt 创建了新 thread');
      } else if (operationState?.status === 'started'
        && operationKeys === 'status\0threadId\0threadMode\0turnId'
        && worldIdentifierIsValid(operationState.threadId)
        && worldIdentifierIsValid(operationState.turnId)) {
        transaction = await commit(() => store.recordInvocation(transaction, {
          threadId: operationState.threadId,
          turnId: operationState.turnId,
          threadMode: operationState.threadMode
        }));
      } else {
        fail('WORLD_OVERVIEW_INVOCATION_OUTCOME_UNKNOWN',
          'App Server ledger 无法证明世界观 operation 是否已启动');
      }
    }
    if (response === undefined) {
      if (transaction.phase !== 'running') {
        fail('WORLD_OVERVIEW_INVOCATION_OUTCOME_UNKNOWN', '世界观 dispatch 状态无法安全收敛');
      }
      if (typeof reconcileWorldTurn !== 'function') {
        fail('WORLD_OVERVIEW_RECONCILIATION_UNAVAILABLE',
          '世界观 exact turn 必须通过 App Server 端口对账');
      }
      const reconcileInvocation = Object.freeze({
        ...worldInvocationEnvelope(transaction, taskData, outputSchema),
        threadId: transaction.invocation.threadId,
        turnId: transaction.invocation.turnId
      });
      response = await reconcileWorldTurn(reconcileInvocation);
      assertInvocationIntact(reconcileInvocation, transaction.inputFingerprint);
      if (!['completed', 'failed', 'blocked', 'cancelled', 'incomplete'].includes(
        response?.status
      )) {
        fail('WORLD_OVERVIEW_INVOCATION_OUTCOME_UNKNOWN',
          'exact 世界观 turn 对账未能证明可信终态，禁止启动新 turn');
      }
    }
  } else {
    const binding = await prepareAttempt(1);
    transaction = await commit(() => store.beginDispatch(binding));
    ({ response, transaction, terminalError } = await runBoundTurn(transaction));
  }
  let result;
  while (result === undefined) {
    try {
      response = trustedWorldResponse(response, transaction.threadMode);
      result = canonicalResult({
        response,
        invocation: transaction.invocation,
        outputSchema
      });
    } catch (error) {
      const retryable = (error?.code === 'WORLD_OVERVIEW_TURN_NOT_COMPLETED'
        && response?.status === 'failed') || [
        'WORLD_OVERVIEW_AGENT_TOOL_CALL_REJECTED',
        'WORLD_OVERVIEW_AGENT_OUTPUT_INVALID'
      ].includes(error?.code);
      if (!retryable || transaction.attempt >= attemptLimit) {
        const finalError = terminalError ?? error;
        if (['WORLD_OVERVIEW_TURN_NOT_COMPLETED',
          'WORLD_OVERVIEW_AGENT_TOOL_CALL_REJECTED',
          'WORLD_OVERVIEW_AGENT_OUTPUT_INVALID'].includes(error?.code)) {
          await commit(() => store.retireTerminal({
            ...transaction,
            status: response.status,
            errorCode: worldIdentifierIsValid(finalError?.code) ? finalError.code : error.code
          }));
        }
        throw finalError;
      }
      await authorizeNewWork();
      const retry = await prepareAttempt(transaction.attempt + 1);
      transaction = await authorizeNewWork(() => store.beginRetry(transaction, retry));
      ({ response, transaction, terminalError } = await runBoundTurn(transaction));
    }
  }
  const revision = await commit(() => store.publish({
    operationId: transaction.operationId,
    attempt: transaction.attempt,
    threadMode: transaction.threadMode,
    priorInvocations: transaction.priorInvocations,
    sourceFingerprint: transaction.sourceFingerprint,
    sourceSeal: transaction.sourceSeal,
    templateRevision: transaction.templateRevision,
    model: transaction.model,
    capabilityFingerprint: transaction.capabilityFingerprint,
    capacity: transaction.capacity,
    invocation: transaction.invocation,
    inputFingerprint: transaction.inputFingerprint,
    prompt: transaction.prompt,
    genre: result.genre,
    content: result.content
  }));
  return Object.freeze({ genre: revision.genre, content: revision.content });
};
