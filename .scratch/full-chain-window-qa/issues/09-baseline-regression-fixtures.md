# 基线回归缺少外部表显式锁定

Status: ready-for-agent
Blocked by: none

原基线 npm run check 的两项真实队列测试在导入外部表后立即生成队列，违反 ADR 0005 的显式锁定规则，以 PRODUCTION_REVIEW_REQUIRED 失败。产品实窗导入→编辑→锁定→导出已经成功。

GATE: Local Fix / Local Fix Only，只修测试夹具，不放松产品保护。2 个既有测试与 1 个共用夹具，预算 65 行；通过真实 ProductionWorkbenchOperations.lock 发布并核验 published，再继续各自的队列/系列权威断言。修改前两个原文件保存在 rollback/009-baseline-fixtures，新增夹具回滚删除；基线失败日志为原始红测。验收两项测试及发布回归通过。
