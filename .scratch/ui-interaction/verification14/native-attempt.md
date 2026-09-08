# 原生目录选择补验记录

2026-09-08：按 computer-use 技能读取运行指导后，实际调用 node_repl 初始化 `@oai/sky`。初始化在列出窗口前返回 `failed to write kernel assets: 系统找不到指定的路径。 (os error 3)`；会话 reset 成功，重试一次仍失败，因此停止。

没有启动桌面程序、操作目录选择器或写出交付文件，也没有模拟 bridge 或改用 PowerShell UI Automation。此结果只表示本次自动化运行时不可用，不表示产品原生导出失败。目录选择、取消无交付和完成后打开目录仍缺真实交互证据，Ticket 14 保持未完成。已有服务、桌面编译及浏览器证据见 [README](README.md)。

## 有界原因定位补充（2026-09-08）

再次读取官方 `computer-use/26.901.41123` 的 `SKILL.md` 和 `docs/guidance.md`，并读取当前 `node_repl.js` 工具说明。本轮没有重复初始化 `@oai/sky`，没有 reset；只进行一次不同目的的最小诊断，排除桌面依赖加载：

```js
nodeRepl.write(JSON.stringify({
  cwd: nodeRepl.cwd,
  tmpDir: nodeRepl.tmpDir,
  homeDir: nodeRepl.homeDir
}));
```

该调用仍直接返回 `failed to write kernel assets: 系统找不到指定的路径。 (os error 3)`，没有输出执行上下文。此调用没有包导入、文件写入或 Windows 窗口操作，因此可以将失败定位到 **node_repl 工具内核资产初始化阶段**；现有证据不足以归因于 `@oai/sky` 模块解析、桌面应用或产品的目录选择器。

只读路径检查结果：

- 根工作树 `C:/Users/liuzhuonan/.codex/worktrees/2dd7/CodeX-Asset-Batch-Tool` 存在。
- 本次工作树 `C:/Users/liuzhuonan/.codex/worktrees/ui14/CodeX-Asset-Batch-Tool` 存在。
- 系统临时目录 `C:/Users/liuzhuonan/AppData/Local/Temp/` 存在。
- 官方 workspace runtime 的 `dependencies/node/bin/node.exe` 和 `dependencies/node/node_modules` 存在。
- Computer Use 插件说明要求由 `node_repl` 按包名导入其 `cua_node` 的 `@oai/sky`，不是从工作区 Node 启动替代协议客户端。workspace Node 路径存在不能证明 Computer Use 内核可用。

工具错误未返回缺失的具体内核资产目标路径，现有工具参数也没有工作目录／内核资产目录的覆盖选项。`js_add_node_module_dir` 只增加包解析目录，无法处理发生在任何 JavaScript 执行之前的内核写入错误。因此本轮没有发现可在项目任务范围内纠正的明确路径，未修改全局配置、bundled runtime、插件文件或用户目录，也未搜索／直接启动 Computer Use helper。

结论：本轮在可用工具接口范围内无法修复该初始化故障，停止进一步相同重试。没有实际列出窗口、选择或取消目录、导出或自动打开交付目录；原生交互证据仍缺，产品和 Ticket 状态未改动。
