import Ajv2020 from 'ajv/dist/2020.js';

import { fail } from './contracts.mjs';
import { IdentitySealStore } from './identity-seal-store.mjs';
import {
  WORLD_OVERVIEW_TEMPLATE_REVISION,
  assertWorldCapacityMeasurement,
  assertWorldModelCapability,
  worldIdentifierIsValid,
  worldOverviewInputFingerprint,
  worldOverviewOutputSchema,
  worldOverviewPrompt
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
      outputSchema: invocation.outputSchema
    });
  } catch (error) {
    fail('WORLD_OVERVIEW_INVOCATION_TAMPERED', '世界观 invocation 已被 Agent 端口篡改', error);
  }
  if (actualFingerprint !== expectedFingerprint) {
    fail('WORLD_OVERVIEW_INVOCATION_TAMPERED', '世界观完整正文或 schema 绑定在调用期间发生变化');
  }
};

const canonicalResult = ({ response, invocation, outputSchema }) => {
  if (response?.status !== 'completed') {
    fail('WORLD_OVERVIEW_TURN_NOT_COMPLETED', 'blocked、cancelled 或 incomplete 世界观 turn 不得提交');
  }
  if (response.threadId !== invocation.threadId || response.turnId !== invocation.turnId) {
    fail('WORLD_OVERVIEW_INVOCATION_IDENTITY_CONFLICT', '世界观响应不属于已持久化 exact thread/turn');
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
  worldTargetModel,
  resolveWorldModelCapability,
  measureWorldInvocation,
  runWorldTurn,
  reconcileWorldOperation,
  reconcileWorldTurn,
  worldMaybeFault
}) => {
  if (typeof operationId !== 'string' || !operationId.trim()) {
    fail('INVALID_OPERATION_ID', '世界观 operationId 格式无效');
  }
  const seal = await new IdentitySealStore(projectRoot).readCurrent();
  if (seal === null) {
    fail('WORLD_OVERVIEW_IDENTITY_NOT_SEALED', '全部归并与人工审核封存正式 ID 后才能生成世界观');
  }
  const sourceSeal = Object.freeze({ sealId: seal.sealId, sealHash: seal.sealHash });
  const store = new WorldOverviewStore(projectRoot, { maybeFault: worldMaybeFault });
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
  if (typeof worldTargetModel !== 'string' || !worldTargetModel.trim()) {
    fail('WORLD_OVERVIEW_MODEL_CAPABILITY_UNVERIFIED', '世界观目标模型运行配置缺失');
  }
  const prompt = worldOverviewPrompt(document.normalizedText);
  const outputSchema = worldOverviewOutputSchema();
  const sealReference = sourceSeal;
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
    let activeTransaction = binding;
    let registeredIdentity = null;
    const recordInvocationIdentity = async (identity) => {
      if (!worldIdentifierIsValid(identity?.threadId) || !worldIdentifierIsValid(identity?.turnId)) {
        fail('WORLD_OVERVIEW_INVOCATION_IDENTITY_INVALID', '世界观调用缺少 exact thread/turn');
      }
      if (registeredIdentity && (registeredIdentity.threadId !== identity.threadId
        || registeredIdentity.turnId !== identity.turnId)) {
        fail('WORLD_OVERVIEW_INVOCATION_IDENTITY_CONFLICT', '世界观调用 identity 不能重新绑定');
      }
      const exactIdentity = Object.freeze({ threadId: identity.threadId, turnId: identity.turnId });
      activeTransaction = await store.recordInvocation(binding, exactIdentity);
      registeredIdentity ??= exactIdentity;
    };
    const agentInvocation = Object.freeze({
      operationId: binding.operationId,
      model: binding.model,
      capabilityFingerprint: binding.capabilityFingerprint,
      contextWindowTokens: binding.capacity.contextWindowTokens,
      outputReservationTokens: binding.capacity.outputReservationTokens,
      inputTokensUpperBound: binding.capacity.inputTokensUpperBound,
      sourceFingerprint: binding.sourceFingerprint,
      sealReference: binding.sourceSeal,
      templateRevision: binding.templateRevision,
      inputFingerprint: binding.inputFingerprint,
      prompt,
      outputSchema: structuredClone(outputSchema),
      recordInvocationIdentity
    });
    const turnResponse = await runWorldTurn(agentInvocation);
    assertInvocationIntact(agentInvocation, binding.inputFingerprint);
    if (!registeredIdentity) {
      fail('WORLD_OVERVIEW_INVOCATION_IDENTITY_NOT_PERSISTED',
        '世界观 turn 返回前未持久化 exact thread/turn');
    }
    return { response: turnResponse, transaction: activeTransaction };
  };
  if (transaction !== null) {
    const recoveredFingerprint = worldOverviewInputFingerprint({
      sourceFingerprint: document.sourceFingerprint,
      sealReference,
      model: transaction.model,
      capabilityFingerprint: transaction.capabilityFingerprint,
      prompt,
      outputSchema
    });
    if (recoveredFingerprint !== transaction.inputFingerprint) {
      fail('WORLD_OVERVIEW_OPERATION_CONFLICT', '活动世界观 transaction 不属于完整当前剧本 invocation');
    }
    if (transaction.phase === 'dispatching') {
      if (typeof reconcileWorldOperation !== 'function') {
        fail('WORLD_OVERVIEW_RECONCILIATION_UNAVAILABLE',
          'dispatching 世界观 operation 必须通过 App Server ledger 对账');
      }
      const operationInvocation = Object.freeze({
        operationId,
        model: transaction.model,
        capabilityFingerprint: transaction.capabilityFingerprint,
        contextWindowTokens: transaction.capacity.contextWindowTokens,
        outputReservationTokens: transaction.capacity.outputReservationTokens,
        inputTokensUpperBound: transaction.capacity.inputTokensUpperBound,
        sourceFingerprint: document.sourceFingerprint,
        sealReference,
        templateRevision: WORLD_OVERVIEW_TEMPLATE_REVISION,
        inputFingerprint: transaction.inputFingerprint,
        prompt,
        outputSchema: structuredClone(outputSchema)
      });
      const operationState = await reconcileWorldOperation(operationInvocation);
      assertInvocationIntact(operationInvocation, transaction.inputFingerprint);
      const operationKeys = operationState && typeof operationState === 'object'
        && !Array.isArray(operationState) ? Object.keys(operationState).sort().join('\0') : '';
      if (operationState?.status === 'not_started' && operationKeys === 'status') {
        ({ response, transaction } = await runBoundTurn(transaction));
      } else if (operationState?.status === 'started'
        && operationKeys === 'status\0threadId\0turnId'
        && worldIdentifierIsValid(operationState.threadId)
        && worldIdentifierIsValid(operationState.turnId)) {
        transaction = await store.recordInvocation(transaction, {
          threadId: operationState.threadId,
          turnId: operationState.turnId
        });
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
        operationId,
        model: transaction.model,
        capabilityFingerprint: transaction.capabilityFingerprint,
        contextWindowTokens: transaction.capacity.contextWindowTokens,
        outputReservationTokens: transaction.capacity.outputReservationTokens,
        inputTokensUpperBound: transaction.capacity.inputTokensUpperBound,
        sourceFingerprint: document.sourceFingerprint,
        sealReference,
        templateRevision: WORLD_OVERVIEW_TEMPLATE_REVISION,
        inputFingerprint: transaction.inputFingerprint,
        prompt,
        outputSchema: structuredClone(outputSchema),
        threadId: transaction.invocation.threadId,
        turnId: transaction.invocation.turnId
      });
      response = await reconcileWorldTurn(reconcileInvocation);
      assertInvocationIntact(reconcileInvocation, transaction.inputFingerprint);
    }
  } else {
    if (typeof resolveWorldModelCapability !== 'function'
      || typeof measureWorldInvocation !== 'function' || typeof runWorldTurn !== 'function') {
      fail('WORLD_OVERVIEW_AGENT_UNAVAILABLE', '世界观 Agent 与模型容量端口尚未配置');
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
    let rawMeasurement;
    try {
      rawMeasurement = await measureWorldInvocation(Object.freeze({
        model: capability.model,
        capabilityFingerprint: capability.capabilityFingerprint,
        prompt,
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
      outputSchema
    });
    const binding = {
      operationId,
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
      inputFingerprint
    };
    transaction = await store.beginDispatch(binding);
    ({ response, transaction } = await runBoundTurn(transaction));
  }
  const result = canonicalResult({
    response,
    invocation: transaction.invocation,
    outputSchema
  });
  const revision = await store.publish({
    operationId: transaction.operationId,
    sourceFingerprint: transaction.sourceFingerprint,
    sourceSeal: transaction.sourceSeal,
    templateRevision: transaction.templateRevision,
    model: transaction.model,
    capabilityFingerprint: transaction.capabilityFingerprint,
    capacity: transaction.capacity,
    invocation: transaction.invocation,
    inputFingerprint: transaction.inputFingerprint,
    genre: result.genre,
    content: result.content
  });
  return Object.freeze({ genre: revision.genre, content: revision.content });
};
