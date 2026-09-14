# 03: 补齐浏览器图库媒体鉴权

**What to build:** 让浏览器模式中的合法系列图片、回收站图片和返修参考图通过现有 capability 正常显示，同时保持未授权、错来源、跨项目和写请求拒绝。

**Blocked by:** 01：冻结图库功能与真实性能基线

**Status:** done

**Source:** [图库性能、正确性与安全改造规格](../spec.md)

- [x] 合法媒体 URL 统一通过既有浏览器资源 helper 携带 capability，不在各界面手写不同规则。
- [x] 服务端只为精确系列图片、回收站图片和返修参考图路径允许 GET/HEAD，不放宽整个 API 或写方法。
- [x] 无 token、错 token、错 Origin/Referer、跨项目 ID 和 POST 请求继续被拒绝。
- [x] WPF 桌面原生鉴权与图库导出路径不受影响。
- [x] 真实受保护 browserMode 和现有安全测试覆盖新增路径。

## Comments

- 回收站与返修参考图沿用既有 `browserApiResourceUrl`；系列图库移除裸媒体 URL，改用同一 helper。
- 浏览器查询 capability 仅新增三条带严格项目、删除记录和图片编号格式的媒体路径，并限定 GET/HEAD。对应路由的 HEAD 保留内容头但不发送图片正文。
- 验证：浏览器/桌面鉴权、图库媒体路由与系列媒体路由 30 项通过；真实 browserMode 服务覆盖三类查询 capability；704 个 Node 模块语法检查、服务导入、类型检查和生产构建通过。图库导出和桌面桥接代码均未修改。
