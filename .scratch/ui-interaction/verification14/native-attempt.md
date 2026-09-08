# 原生目录选择补验记录

2026-09-08：按 computer-use 技能读取运行指导后，实际调用 node_repl 初始化 `@oai/sky`。初始化在列出窗口前返回 `failed to write kernel assets: 系统找不到指定的路径。 (os error 3)`；会话 reset 成功，重试一次仍失败，因此停止。

没有启动桌面程序、操作目录选择器或写出交付文件，也没有模拟 bridge 或改用 PowerShell UI Automation。此结果只表示本次自动化运行时不可用，不表示产品原生导出失败。目录选择、取消无交付和完成后打开目录仍缺真实交互证据，Ticket 14 保持未完成。已有服务、桌面编译及浏览器证据见 [README](README.md)。
