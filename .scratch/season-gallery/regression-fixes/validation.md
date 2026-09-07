# 任务 02 后续完整回归修复

日期：2026-09-06。用户在任务 02 完成后要求继续修复剩余失败。本记录保留任务 02 原验证事实，并单独记录这次追补修复；没有执行提交。

## 修复结果

1. 图库：正式回执已经落盘、当前索引尚未发布时，首次重建漏掉自定义旧文件名的精确历史别名覆盖关系。重用既有覆盖判定，避免将同一正式输出作为另一历史资产重新认领；未放宽文件所有权。两个依赖历史别名存在的测试显式创建旧状态。
2. 并发：Windows owner 进程查询原本发生在 mutation guard 内，挡住合法 owner 的释放，导致 receipt/journal 已持久化后返回 RELEASE_UNCERTAIN。查询移到 guard 外，guard 内必须核对同一 token 和完整 owner 身份后才能回收。半写入或不可读的预读只失去回收资格，正式验证仍在 guard 内进行，永久坏锁仍拒绝。
3. Windows 测试：用真实 SetCreationTimeUtc 控制相同文件的创建时间，保留 inode、内容及重放断言，不依赖磁盘必须启用自动名称隧道。
4. 世界观测试：fixture 对齐当前实体／造型提取与身份合并合同；结果未知场景提供实际候选，确保确实调用远端合并。原封存、取消、终态与禁止重试断言保持。
5. 架构：按现有职责提取协议常量、校验、恢复、共享资产初始化、工作区导航等。重要性组件和跨季组件迁入独立 UI 分区，旧路径保留转导出，Context 和 adapter 仍各只有一个实例。未提高架构阈值。

## 验证证据

| 检查 | 结果 | 日志 |
| --- | --- | --- |
| 图库原 3 个失败场景 | 3 通过 | [gallery-after.log](gallery-after.log) |
| Windows 原 2 个失败场景 | 2 通过 | [windows-after.log](windows-after.log) |
| 锁确定性测试红基线 | 使用原锁源码快照，4 项按预期失败，明确指出 owner 查询占用 guard | [lock-observation-before.log](lock-observation-before.log) |
| 最新锁协议、Windows 兼容与新增边界测试 | 22 通过，含 6 项新增测试 | [lock-observation-after.log](lock-observation-after.log) |
| 跨进程压力 | 5 轮，每轮 4 组全部通过 | [concurrency-after.log](concurrency-after.log) |
| 工作区、Codex turn 端口、世界观 | 96 通过 | [workspace-world-ports-after.log](workspace-world-ports-after.log) |
| 架构 | 10 通过，原阈值未变 | [architecture-after.log](architecture-after.log) |
| Python 全套 | 131 + 197 = 328 通过 | [python.log](python.log) |
| Node 语法 | 603 个模块通过 | [node-syntax.log](node-syntax.log) |
| 服务入口导入 | 通过 | [server-imports.log](server-imports.log) |
| 类型检查 | 通过 | [typecheck.log](typecheck.log) |
| 前端构建 | 通过，保留既有大块提示 | [build.log](build.log) |
| 完整 Node 首轮 | 2629 通过、2 失败、4 跳过；剩余为结构测试旧读取路径 | [full-node.log](full-node.log) |
| 最后两个结构测试修复后联合复验 | UI、架构及新增锁共 37 项通过 | [ui-final-after.log](ui-final-after.log) |
| 完整 Node 最终轮 | 2641 项：2637 通过、0 失败、4 跳过；约 17 分 37 秒 | [full-node-final.log](full-node-final.log) |

新增 6 项锁测试在首轮完整 Node 已开始后写入，已独立运行并包含在 22 项绿测试中。最终轮完整 Node 已将它们统一纳入，也包括最后的半写入观察防护、提取后未用 import 清理、格式整理及结构测试读取位置修正。最终进程退出码为 0；任务 02 当时的 53 个失败以及首轮追补出现的 2 个结构测试失败均已消除，没有增加跳过项。

## 审查与范围

- 独立只读架构审查：17 个清单提取模块无遗漏自由变量；对应声明 AST 与本轮 baseline 一致；原公开导出不变，无新分区反向依赖原门面。
- 补充审查：3 处路由／校验提取、Python 函数、共享资产初始化和 UI 分区保留原语义；共享资产提取曾遗漏 bare this 参数，已在定向测试发现并修正，最终联合 96 项通过。
- 行为审查：未放宽 stale 回收、图库文件所有权、世界观终态或正式身份封存。锁预读半写入窗口已修复。测试超时等待已绑定取消信号，恢复 execFile 和终止隐藏子进程先于等待竞争任务收尾。
- 最终 Standards 与 Spec 复查均无剩余发现；测试清理及结构测试读取位置的最后两项复查均已关闭。
- [全量工作区范围检查](workspace-scope.log) 包含所有既有 tracked/untracked 差异及本次审计快照，超过单个小补丁预算，不能据此将整个工作区认作本轮改动。[本轮差异清单](scope.json) 和 [补丁](regression.patch) 单独对照本轮开始时的 baseline，文本比较统一行尾；分阶段 Gate 及扩展预算见 [plan.md](plan.md)。
- 保留任务 01、任务 02 及其他已有修改，不回退、不暂存、不提交；此前关于纳入已有未跟踪源码的提交确认没有被替代。

本轮对照 baseline 的最终范围为 65 个源文件／测试文件，文本新增 2234 行、删除 1817 行，主要为职责提取与保留门面的迁移。所有必需修复和验证均已完成。
