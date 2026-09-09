# 提取消解未完成，顶部却显示审核已完成

Status: needs-triage
Blocked by: 用户完成本轮反馈并要求统一修改

## 用户反馈

用户截图中，顶部 CURRENT BATCH 显示“审核已完成”，提示“请在工作台核对队列后显式生成世界观及制作说明”；下方“资产提取与消解”仍显示“运行中”。用户指出前置流程未完成，审核却被提前显示为完成。

截图证据：`artifacts/full-chain-window-qa/evidence/3-episode-live-monitor/02-premature-review-complete.png`。

## 实际项目与代码证据

2026-09-09 12:27（北京时间），clean-050 的目标项目 run 为 `running`，仍有 `merge / block-001` 活跃调用，没有最终完成记录。

12:28:13 使用 clean-050 包内的 `readProductionWorkbench` 只读读取用户正在运行的真实项目，再通过对应 UI 展示函数，复现：

```json
{
  "sourceKind": "empty",
  "assetCount": 0,
  "review": { "canInitialize": false, "sourceRevision": null, "caseCount": 0 },
  "production": {
    "phase": "review",
    "canGenerate": false,
    "blockedReason": "请先完成剧本分析与人工核对。"
  },
  "banner": { "label": "审核已完成", "statusLabel": "待生成", "state": "paused" }
}
```

根因链：

1. `src/server/production-workbench-review.mjs`：归并 partition 尚不存在时，返回 `canInitialize: false`、`sourceRevision: null`、`cases: []`，表示审核尚不可用。
2. `src/server/production-workbench-content.mjs`：没有制作内容时默认投影为 `production.phase: review`，未区分上游尚未准备好。
3. `src/ui/features/workbench/production-pipeline-presentation.mjs`：仅以 `cases.length === 0` 选择“审核已完成”，未判断审核是否存在或可开始。
4. `src/ui/features/workbench/use-screenplay-pipeline-presentation.ts`：优先采用该 production banner 并提前 return，覆盖后面的真实提取、归并运行状态。

后台 `canGenerate` 仍为 false。本次证据确认的是错误完成提示与阶段优先级，不声称后台已经放行世界观或制作说明生成。

## 后续工作内容与验收

统一修改时修正阶段就绪条件和展示优先级。上游未完成、审核尚不可用时必须展示真实提取／归并进度；缺少审核数据和空疑点列表不能表示用户已审核。进入可核对状态、无待处理疑点、用户确认等含义需准确区分，顶栏与流程卡片一致。核对运行、失败、暂停及真正进入审核的状态，保留已有生成和发布前置校验。

当前仅记录与只读复现，未修改源码、运行包、规则或项目结果。

## Comments

2026-09-09，用户用五集项目截图红框明确显示位置：顶部 CURRENT BATCH 区域的主状态标题（截图当前文字为“本批次已完成”）。分析期间该位置分别显示“正在提取第 X 至第 Y 集候选”“正在消解”“评估重要性中”。不增加逐集卡片、Subagent 状态或新进度区，也不把文案仅放进下方六步流程卡片。旧审核或旧出图批次的已完成标题不得覆盖当前正在运行的分析阶段。此条记录用户指定位置，不宣称 UI 已修改或发行包已更新。
