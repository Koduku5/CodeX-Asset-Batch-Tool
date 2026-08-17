export const semanticBridgePrompt = (bridgePackage) => `使用 $ka-cross-episode-identity-recall 分析下面这一个跨集身份线索 JSON，并按本次调用提供的 output schema 返回结果。

<semantic-bridge-json>
${JSON.stringify(bridgePackage)}
</semantic-bridge-json>`;
