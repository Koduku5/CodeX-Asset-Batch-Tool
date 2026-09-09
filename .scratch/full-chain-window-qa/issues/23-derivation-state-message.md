# 衍生暂停和取消后仍声称可以派发

Status: ready-for-agent
Blocked by: none

真实窗口中，QA 小样补充图批次已取消、取消计数 1、等待 0，但批次及需求明细仍展示“衍生批次已入队，可以派发”。暂停时也保留相同文案。

链路：持久 derivation-batch-store 保存用户 pause/cancel 意图，领取入口已检查该意图；revision supervisor 描述底层冻结队列，其排队文案不包含上层意图；gallery-derivation-batch-service 合并了正确状态，却原样转发 execution.message；两个窗口明细都读取此字段。实际派发保护已有回归，不能通过改动它来修复展示。

GATE: Local Fix / Local Fix Only。仅在已有公开状态投影中让暂停、取消、在途收尾及已完成需求使用对应说明，继续保留活动状态、恢复诊断结构和原始持久任务。约 20 行产品代码。以真实批次服务、持久控制和 supervisor 测试暂停、继续、取消，并验证输入队列和图片未变。原文件、正反补丁及 hash 回滚位于 rollback/023-derivation-state-message；实窗更新后验收。
