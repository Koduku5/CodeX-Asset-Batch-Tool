# 自动调度暂停续跑在归并入口失败

Status: ready-for-agent
Blocked by: none

实窗证据：指定原版发行包，五集 DOCX 六路分析完成后暂停、继续；提示“归并块 run fence 与调用前提不一致”，run 变成 running 但没有活动调用，归并停在 0/1。截图 artifacts/full-chain-window-qa/evidence/06-resume-merge-failure.png。

上下游：continue 正确轮换 executionId / fenceEpoch；冻结计划的初始 fence 必须保持不可变；自动调度从计划读取 ready.runFence，却同时从准入服务取得新的 admission.runFence；runner 使用后者构造调用，prepareMergeInvocation 因两个代号不同拒绝。手动归并路径已接受调用方当前 fence。完成写入仍由准入服务校验，不能删掉一致性或退休调用检查。

GATE：局部修复，仅 scheduler-coordinator.mjs 一处调用实参以及 supervisor 回归用例；预算 2 文件、80 行以内，不改持久协议、架构及功能。修改前完整文件快照和 SHA256 在 artifacts/full-chain-window-qa/rollback/001-scheduler-resume/。原发行包保持原样，实窗复测使用独立修复副本及隔离数据。

验收：先在原代码下红测，覆盖协议 1 与 2 的暂停→继续→自动归并；不重跑已完成单集，归并仅执行一次、使用当前 fence、重复调度不重复提交；既有旧 epoch / 取消 / 崩溃恢复检查通过；实际五集窗口流程成功续跑。每次修复保留正反补丁和实际验证日志。
