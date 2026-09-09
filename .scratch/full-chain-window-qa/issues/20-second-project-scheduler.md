# 一个项目运行时，第二个项目启动被同进程全局调度锁拒绝

Status: ready-for-agent
Blocked by: none

诊断 04 实窗：五集项目正在归并时，新导入第一季 TXT 小样并转换第 1 季，点击开始。切分成功，但 schedule 返回 SCREENPLAY_SCHEDULER_BUSY，UI 显示“已有独立 scheduler 实例持有全局调度权威”，新项目没有活动调用。原五集任务继续运行。

上游 use-screenplay-pipeline-actions 对每个项目调用 start → schedule(projectId)。supervisor 共用同一 coordinator，但 run 每次均以独占 withScreenplaySchedulerOwner 包装整个调用；同进程第二次也被拒绝。下游池支持跨项目公平调度，但只读取调用开始时 selectedProjects，无法接入后到的项目。beginScreenplaySchedulerOperation 还会移除旧 running operation，所以不能简单放宽锁或重入后并行跑旧函数。

所需验收：同一桌面内第二项目应有真实排队或被同一调度器接管，不能报成独立实例；保留跨实例排他、全局 12 ticket/Agent 容量、公平性、取消/暂停/删除隔离、operation 幂等与重启恢复。当前只登记及诊断，尚未选择改动方案，不能记为已修复。

## Comments

GATE: Local Fix / Local Fix Only，后到请求先排队。同一 coordinator 的请求串行进入现有完整 run；已有单次跨项目公平池、全局容量、独立实例锁及 operation 账本原样保留。不在持有旧 operation 时再开启新 journal。新 helper 仅保存当前进程请求与等待状态，重启仍从既有持久 run 状态恢复；前项失败必须排空释放后继续后项。UI 读取 schedulerQueued，显示等待调度，切换项目后继续轮询并允许暂停/取消。预算 60 行 helper、20 行接线/展示，回归覆盖同实例第二项目、取消等待项、跨实例仍拒绝与前项失败不毒化队列。修改前文件位于 rollback/020-local-scheduler-queue。此修复不声称支持运行中动态扩展同一轮池成员。
