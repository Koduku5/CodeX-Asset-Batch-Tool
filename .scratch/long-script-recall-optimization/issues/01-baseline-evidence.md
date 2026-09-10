# 基线与采证工具

Status: done
Blocked by: none

## 工作内容

独立工作树、固定基线、参数化运行报告与困难案例清单。

## 验收条件

报告区分prepared/实际调用/缓存，原证据只读；缺usage不可冒充0。

## Comments

2026-09-10 用户批准完整实施计划；原12票不重开，保留历史正式资料。

2026-09-10 采证入口已参数化项目、运行manifest和输出目录。原三集214文件/五集326文件独立复制回放，原件与副本SHA保持；旧回执由离线私有reader校验原文，不要求当前产品兼容旧协议。最终33个精确thread/turn用量可对账，缺usage保持unavailable，全部失败、重试和零调用重评分别记录。完整证据索引见 [验收报告](../acceptance-report.md)。

2026-09-10 隔离 APP 采证完成：架构工作树在 4189 使用真实 createApplicationServer/public supervisor、独立工作区及已安装 Edge/Playwright 完成 10 项实际 UI 交互、8 项公开 HTTP 检查。双页面真实 409 CAS、默认选择/清空/撤销、来源不足双方材料、历史条目只读及窄屏展示均通过；原 4179/PID31748 与原 main 数据未操作，隔离服务 4189/PID7060 保留。此验收用确定性模型 fixture，不计为业务模型调用或召回精度实跑。证据：[隔离应用验收](../../../artifacts/architecture-acceptance/ui/acceptance.md)、[浏览器结果](../../../artifacts/architecture-acceptance/ui/browser-acceptance.json)。
