# Issue tracker: Local Markdown

- 每个功能使用 `.scratch/<feature-slug>/`。
- 规格保存为 `.scratch/<feature-slug>/spec.md`。
- 任务分别保存为 `.scratch/<feature-slug>/issues/<NN>-<slug>.md`，从 `01` 按依赖顺序编号，每个任务独立成文。
- 每项任务包含 `Status`、`Blocked by`、工作内容和验收条件。前置任务用编号、标题或相对路径标识。
- “发布到任务跟踪器”表示写入对应本地文件；读取任务时包含其评论。
- 只执行前置任务已完成的任务；实施完成记为 `Status: done`。
- `to-tickets` 生成的任务初始为 `ready-for-agent`，无需再次 triage。状态名称见 [triage-labels.md](triage-labels.md)。
- 讨论追加在 `## Comments` 中，保留历史决定。
- 若使用 `wayfinder`，地图保存为 `.scratch/<effort>/map.md`，决策任务分别放在该功能的 `issues/` 中，记录 `Type`、`Blocked by` 和 `Status: open|claimed|resolved`；开始工作前认领，解决后把 `## Answer` 的结果链接回地图。
