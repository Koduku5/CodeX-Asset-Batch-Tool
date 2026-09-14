# 03: 补齐浏览器图库媒体鉴权

**What to build:** 让浏览器模式中的合法系列图片、回收站图片和返修参考图通过现有 capability 正常显示，同时保持未授权、错来源、跨项目和写请求拒绝。

**Blocked by:** 01：冻结图库功能与真实性能基线

**Status:** ready-for-agent

**Source:** [图库性能、正确性与安全改造规格](../spec.md)

- [ ] 合法媒体 URL 统一通过既有浏览器资源 helper 携带 capability，不在各界面手写不同规则。
- [ ] 服务端只为精确系列图片、回收站图片和返修参考图路径允许 GET/HEAD，不放宽整个 API 或写方法。
- [ ] 无 token、错 token、错 Origin/Referer、跨项目 ID 和 POST 请求继续被拒绝。
- [ ] WPF 桌面原生鉴权与图库导出路径不受影响。
- [ ] 真实受保护 browserMode 和现有安全测试覆盖新增路径。

