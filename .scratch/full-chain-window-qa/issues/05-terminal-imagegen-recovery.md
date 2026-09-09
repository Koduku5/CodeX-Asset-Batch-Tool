# 已失败 ImageGen 仍持有本地执行租约

Status: ready-for-agent
Blocked by: none

旧项目已定位于 artifacts/release/KA-Asset-Batch/workspace/projects/3-bd550778a59c。原生任务的 exact turn 已 completed，唯一 imageGeneration item 为 failed、savedPath null；本地 receipt 仍为 image_started。不得重试该旧生成请求。当前恢复代码只对 image_recorded 结束本地执行槽，image_started 不读取官方终态，旧租约继续续租，从而抑制统一恢复入口。

GATE: Local Fix / Local Fix Only，范围为重启后的本地执行租约交接。通过当前账号客户端有界读取 exact thread/turn/item，沿用已有官方证据解析器；只有证明终态才让统一恢复接管本地槽。全局预约、receipt、journal 保持，由原 RecoveryPort 验证并结算。活跃、未知、读取失败、身份冲突均不得释放。后续轮询可重新核实先前仍活跃的旧调用。禁止按日期过期、删除预约、放宽发布 fence、重新调用 ImageGen。

预算 3 文件、180 行；修改 coordinator、现有 thread-read-recovery 辅助模块和 coordinator 回归测试。变更前快照位于 rollback/004-terminal-recovery，包含问题 04 已有修复，回滚按编号逆序。先在真实调度器恢复场景复现已终止未释放，再验证失败、仍活跃后终止、读失败及错 item；保留全局预约直至 RecoveryPort 接管。修复后需独立构建并实窗恢复，未完成不得记通过。
