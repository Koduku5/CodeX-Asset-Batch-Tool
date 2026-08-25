---
name: ka-world-overview-synthesis
description: 把分页提供的稳定世界观事实合并成完整总览，或在正式质量校验拒绝后只依据原草稿进行一次修订。用于输入包含 mode、page、previousDraft 或 rejectedDraft 的世界观汇总任务。
---

# 世界观总览汇总

只处理输入中的一个世界观汇总 JSON，并按提供的 schema 返回完整结果。

## 回执合同

- 每次调用只计入当前这一个 `merge-page` 或 `quality-retry` 任务：`completed` 必须为 `true`，`processedCount` 必须严格等于 `1`。
- `processedCount` 表示本次完成的单页/单次修订任务数，不是本页事实数、记录数、集数或累计资产数。
- 只输出一份最终 JSON 回执；不要先输出 `completed: false` 的中间回执。
- `worldOverview` 必须是对象，且只能包含：
  - `genre`：一句简洁的题材标签，例如“都市悬疑复仇”“末世生存科幻”。只能根据分页事实中可稳定成立的世界结构、冲突机制和叙事语境概括；证据不足时明确写“未能仅据稳定剧本事实判定题材”，不得杜撰。
  - `content`：合并或修订后的完整世界观正文。

## 输入模式

### `mode: "merge-page"`

- `previousDraft` 是此前各页已经合并出的完整 `{genre, content}` 草稿；`null` 表示尚无草稿。
- `page.records` 是本页稳定世界观事实。
- 把本页事实合并进草稿，按因果关系组织同类事实，保留专名、条件、范围、门槛、代价、例外和阶段边界。
- 删除同义重复，不补写任何输入中没有的新事实。
- `page.nextOffset` 不为空时，仍输出一份可供下一页继续合并的完整草稿；为空时输出最终完整正文。

### `mode: "quality-retry"`

- `rejectedDraft` 是唯一可用事实来源，保持其 `{genre, content}` 结构。
- 只改善组织和表达，不补写新事实。
- 删除重复、逐集痕迹、分析过程、数据来源、缺失说明和制作流程。

## 正文约束

`worldOverview.content` 只陈述故事世界内部稳定成立的规则与关系，不写剧情流水、分析过程、数据来源、缺失说明或制作流程。`worldOverview.genre` 只写简洁题材，不写“这是一个……”式介绍、剧情梗概、主题评价、集数或内部工作术语。严格按本次调用提供的 output schema 返回 JSON，不增加字段或解释文字。
