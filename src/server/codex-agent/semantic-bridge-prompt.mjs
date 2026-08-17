const retryGuidance = (validationFailure) => {
  const message = String(validationFailure?.message ?? validationFailure ?? '')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 480);
  return message
    ? `\n上一次 JSON 未通过本次 output schema 或语义规则校验：${message}\n请重新检查完整回执并修正该问题。`
    : '';
};

export const semanticBridgePrompt = (bridgePackage, validationFailure = null) => `使用 $ka-cross-episode-identity-recall 分析下面这一个跨集身份线索 JSON，并按本次调用提供的 output schema 返回结果。${retryGuidance(validationFailure)}

<semantic-bridge-json>
${JSON.stringify(bridgePackage)}
</semantic-bridge-json>`;
