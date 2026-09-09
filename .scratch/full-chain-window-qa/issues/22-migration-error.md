# 多季预检把可处理的身份缺失误报为服务器异常

Status: ready-for-agent
Blocked by: none

诊断 04 中，外部五类小样已有未完成主体/造型确认的林舟，转换预检应拒绝。真正错误是 HTTP 映射丢失了预检的明确 409 原因，窗口只显示服务异常与诊断编号。日志 188e4dda-abcf-4927-a95b-d9e339d01c69 指向 SEASON_IDENTITY_UNCONFIRMED，从 readWorkbookIdentity.outputIdentities → preflight → API catch → 未识别的普通 Error → 顶层 500。没有发生转换，原资料未改。

GATE: Local Fix / Local Fix Only。为已有 migrationError 工厂增加明确的 SeasonMigrationError 类型，多季 API 仅把该类型转换为公开 HttpError；不按任意 code/status 放行未知异常。预算 15 行产品代码。测试真实预检身份缺失通过真实 HTTP context 映射成 409，保留可操作文案；未知带 status 的 Error 仍不公开。回滚原文件保留于 rollback/022-migration-error。外部无造型字段的确认流程另行核对，不通过伪造身份使预检成功。
