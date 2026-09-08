# 原生目录选择补验记录

日期：2026-09-08。结果：工具运行时阻断，未取得原生成功或取消证据，Ticket 14 保持未完成。

本次按 `computer-use` 技能完整读取 `SKILL.md`、`guidance.md`、`api.md`、`confirmations.md`，使用通过 ALL_TOOLS 实际发现的 `mcp__node_repl__js`，没有仅依据 CUA REPL 能力作判断。

调用过程：

1. 在 node_repl 执行技能规定的 `if (!globalThis.sky) { const { sky } = await import('@oai/sky'); globalThis.sky = sky; }` 初始化。
2. 工具立即返回：`failed to write kernel assets: 系统找不到指定的路径。 (os error 3)`。
3. 调用 `mcp__node_repl__js_reset`，返回 `js kernel reset`。
4. 仅重试一次相同初始化，仍返回完全相同的 kernel assets 路径错误。

错误发生在执行用户 JavaScript 之前，无法进入 `sky.list_apps()` 或获取真实窗口。本次没有启动桌面程序，没有点击目录选择器，没有写出交付目录，也没有模拟 desktop bridge、构造窗口句柄、调用 PowerShell UI Automation 或编写替代 helper。

这只能证明当前原生自动化通道不可用，不能证明产品原生导出失败，也不能将服务测试／浏览器模拟结果代替真实 `OpenFolderDialog` 验收。已有真实图库与原生路由测试、桌面编译、浏览器降级证据仍见 [README](README.md)。目录选择、取消无交付、完成后打开浅目录三个原生交互结果继续保留缺口；需要恢复 node_repl 运行时后，从隔离桌面 fixture 重新补验。
