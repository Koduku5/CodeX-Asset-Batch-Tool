export const candidateExtractionPrompt = ({ rawEpisode }) => `使用 $ka-episode-asset-analysis 分析下面这一个单集 JSON，并按本次调用提供的 output schema 返回结果。

<episode-json>
${JSON.stringify(rawEpisode)}
</episode-json>`;
