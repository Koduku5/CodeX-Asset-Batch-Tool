# 任务 04 续作记录

> 最新用户纠正优先：原任务 04 已撤销（wontfix），不要恢复旧表 Agent 识别、手动分组或无账本兼容。三项导入仍为资产 ID、资产名称、制作说明；名称“小明（校服）”直接提供主体与造型。当前实现是 t04-baseline 上 3 文件净修改，见 t04-name-contract-validation.md 和 name-import-code-hashes.json。最新完整 Node 2662 项、2658 通过、0 失败、4 原有跳过；Python 329 项通过，两个退出码均为 0。真实 UI、类型、语法、构建、双轴及干净提交树检查全部通过。阶段提交使用最后的 name-identity-correction，禁止提交已撤销的旧 T04；结果见 staged-delivery.md。下面内容只保留为历史。

2026-09-07。用户“下一票”授权从已完成的任务 03 进入任务 04。任务 04 已完成并标记 done，没有开始任务 05。首轮完整 Node 的事务模块 560 > 558 行失败已修正。第二轮出现图库恢复测试原生 EPERM 和一个挂起的预设导入测试进程（为取得诊断只终止该已核验进程），整轮退出 1。第三轮完整回归全部通过，历史失败和复测记录保留。

- 读取 AGENTS.md 与 docs/agents/issue-tracker.md、domain.md、相关术语/ADR，再读任务 04、spec.md 和 ticket-adjustment-proposal.md（最新共 13 票）。
- 固定点 t04-baseline 保留本票前工作区；当前 t04-scope.json/t04.patch 为 13 文件 +633/-23，最终摘要 t04-verified-code-hashes.json。
- 实现、边界与证据见 t04-plan.md、t04-validation.md、t04-review.md。功能公开定向 18 项，架构合并 28 项，事务/服务恢复 27 项通过；最新类型、612 模块语法、构建通过；独立 Standards/Spec 修正后各 0 发现。
- 真实 UI 使用隔离项目、实际组件与 API、受控 Agent 答卷；t04-ui-check.mjs / t04-ui-server.mjs / t04-ui.log 与截图。没有操作用户项目或调用真实出图。
- 最终 Node 日志 t04-node-full-acceptance.log，退出码 t04-node-acceptance-exit.txt 为 0：2677 项、2673 通过、0 失败、4 项原有环境跳过。Python 最终日志 t04-python-full-final.log，t04-python-final-exit.txt 为 0、329 项通过。所有测试及 UI 服务均已结束；最终重新核对 13 份源码摘要全部一致。
- 第二轮失败详情及复测在 t04-validation.md。恢复窗口三次定向各 3 项通过（其中一次使用仓库内同层级临时目录）；预设导入独立 8 项通过。两者第三轮完整运行均通过且正常退出。偶发故障根因尚未复现，不据猜测修改源代码或放宽测试。
- 此前唯一新提交仍是 81f4a33（锁竞争修复）。任务 01–04 主体和其他既有改动保留工作区，未暂存/提交；前置未跟踪文件的提交范围确认未获回复，不擅自纳入。
