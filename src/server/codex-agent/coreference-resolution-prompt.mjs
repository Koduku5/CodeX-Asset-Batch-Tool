const retryGuidance = (validationFailure) => {
  const message = String(validationFailure?.message ?? validationFailure ?? '')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 480);
  return message
    ? `\n上一次 JSON 未通过本次 output schema 或语义规则校验：${message}\n请重新检查完整回执并修正该问题。`
    : '';
};

export const coreferenceResolutionPrompt = (casePackage, validationFailure = null) => `使用 $ka-asset-identity-visual-resolution 解析下面这一个资产身份与视觉形态判定 JSON，并按本次调用提供的 output schema 返回结果。${retryGuidance(validationFailure)}

<coreference-case-json>
${JSON.stringify(casePackage)}
</coreference-case-json>`;
