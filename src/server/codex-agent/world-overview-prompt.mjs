const MAX_EMBEDDED_INPUT_BYTES = 512 * 1024;
const WORLD_OVERVIEW_SKILL_READ_COMMAND =
  "Get-Content -LiteralPath '.agents/skills/ka-world-overview-synthesis/SKILL.md' -Raw";

const worldOverviewPrompt = (input) => {
  const json = JSON.stringify(input);
  if (Buffer.byteLength(json, 'utf8') > MAX_EMBEDDED_INPUT_BYTES) {
    throw new Error('世界观汇总输入超过固定 worker 单次上限');
  }
  return `在生成任何回执前，必须先从头到尾完整读取并严格遵守 $ka-world-overview-synthesis。
必须实际执行下面这条只读命令；只声称准备读取或已经读取不算完成：
${WORLD_OVERVIEW_SKILL_READ_COMMAND}
读取成功后，只处理下面这一个世界观总览任务 JSON，并按本次调用提供的 output schema 返回最终结果。

<world-overview-json>
${json}
</world-overview-json>`;
};

export const worldOverviewPagePrompt = ({ page, previousDraft }) => worldOverviewPrompt({
  mode: 'merge-page',
  previousDraft: String(previousDraft ?? ''),
  page: {
    total: page.total,
    offset: page.offset,
    nextOffset: page.nextOffset,
    factsFingerprint: page.factsFingerprint,
    records: page.records
  }
});

export const worldOverviewQualityRetryPrompt = ({ rejectedDraft }) => worldOverviewPrompt({
  mode: 'quality-retry',
  rejectedDraft: String(rejectedDraft ?? '')
});
