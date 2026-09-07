# 11: 为旧项目转换生成完整预检计划

**What to build:** 旧项目转第一季前，明确检查批次是否结束、编号是否冲突、哪些当前资料和图片目录需要转换。

**Blocked by:** [08：支持批量衍生、缺图等待与暂停恢复](08-derivation-batch-wait-and-controls.md)；[10：让后续季匹配自由造型并完成首次正式绑定](10-match-free-visuals-and-first-formal-binding.md)

**Status:** ready-for-agent

**Source:** [季级资产、图库造型与衍生出图规格](../spec.md)

**User stories:** US43、US45（对应规格 User Stories 的编号）

**Acceptance scenarios:** T25、T26、T27

## Acceptance criteria

- [ ] 只有旧批完成或取消且活动执行、锁和恢复收尾后通过准入；暂停或空闲不代表结束。
- [ ] 统一解析原生和外部编号，保留前缀、序号和集号，按目标季添加或替换后缀，已正确编号幂等。
- [ ] 预检建立固定身份、目录及当前投影映射，提前发现编号与路径冲突；失败不提交部分成果。
- [ ] 利用已确认实体归组和目标造型身份规划目录，明确旧临时参考、候选、采用图及正式绑定的过渡。
- [ ] 迁移入口能返回可查看的计划或具体阻塞原因；此任务的预检不实际搬动图片、改写资料或启动新队列。
