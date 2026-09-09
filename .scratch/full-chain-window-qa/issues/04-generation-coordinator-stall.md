# 出图队列就绪后无提示停滞

Status: ready-for-agent
Blocked by: none

实窗：QA 小样导表（qa-18e0684587de），五类各一项，完成核对/锁定/导出后开始首批。提示词准备结束，公开状态长期 queue-ready / desiredState running，界面只说等待桌面宿主自动派发，没有错误。截图 09-generation-dispatch-stalled.png。App Server state ready，授权 connected，imageGeneration/threadLifecycle/account/model 均 true。

只读证据：Windows LocalAppData 的账号容量记录由多个发行/数据目录共享；现有 v4 记录有另一个项目 3-bd550778a59c 的一个未释放预约，以及 2026-09-05 遗留 pendingRuntimeGeneration。本次隔离项目目录不含该旧项目。已复制容量记录到 artifacts/full-chain-window-qa/evidence/capacity-repro，仅对副本执行新 runtime 切换，准确复现 RUNTIME_GENERATION_SWITCH_CONFLICT / another runtime generation switch is pending，见 003-capacity-repro.json。原容量记录未被清空、替换或修改。

上下游待闭环：coordinator.schedulerFor → reconcileSchedulerRuntime 在 rehydrateSchedulerClaims 之前尝试再次切换，旧切换会拒绝新切换；pollOnce 把错误仅保留在内部 lastError，普通批次公开状态没有消费错误，所以用户看到永久等待。需分别修复旧切换恢复顺序、当前批次可见诊断，并验证跨数据目录旧项目不可解析时保留预约保护与明确可操作提示；不得粗暴释放未知任务或绕过全局容量边界。

诊断限制：自动审批拒绝为本次 Node 服务启用 inspector，理由是可能暴露内存、凭据和控制能力。已放弃此路径，使用接口/日志/状态副本复现。没有绕过拒绝。

实施前仍需 GATE、回滚快照和先失败回归。架构和旧任务证据必须保留。

GATE（补充）：先完成旧 runtime 尚未排空又遇下一次重启的最小恢复顺序修复：不覆盖既有 pending 切换，先恢复原预约，原切换完成后再转入最新 runtime；在已有真实调度器恢复测试中参数化双重重启。另以一个纯公开状态投影模块将 coordinator 阻塞映射到批次界面，只暴露白名单格式错误码和中文处理指引，不暴露内部账户、路径、预约凭据。预算 5 文件、120 行；回滚快照在 rollback/003-generation-recovery。不得清除旧预约或修改旧项目。

GATE 补充：实窗旧项目 recovering-output 仍隐藏同一个 coordinator 错误，纯投影范围扩展到 recovering/recovering-output（不覆盖正常正在出图状态）；2 文件 30 行预算，回滚 008-recovery-diagnostic。无错误时保留恢复状态原文，不误显示等待派发。
