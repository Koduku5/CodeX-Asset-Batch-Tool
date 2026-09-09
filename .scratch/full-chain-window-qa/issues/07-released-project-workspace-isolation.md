# 已结算的其他工作区隔离记录不应阻止新领取

Status: ready-for-agent
Blocked by: none

全局调度器在原预约隔离结算后保留 releasedReservations 的隔离指纹。下一工作区启动仍会尝试解析该旧项目，而 project index 仅包含当前 workspace。即使容量已释放，PROJECT_NOT_FOUND 仍会使整个 poll 失败。需区分已结算历史与活动预约。

GATE: Local Fix / Local Fix Only，2 文件 60 行以内，coordinator 与既有真实调度回归。仅当整个 execution 组均为已结算历史且项目明确 PROJECT_NOT_FOUND 时，延迟该项目的隔离记录恢复，不改任何历史数据；活动预约、未完成发布、根身份异常及其他读取异常继续阻断。已有隔离指纹仍供将来打开原项目恢复。快照位于 rollback/006-released-project-isolation。先在旧预约完成后的新 coordinator 重启测试复现，必须证明原记录与容量不变。
