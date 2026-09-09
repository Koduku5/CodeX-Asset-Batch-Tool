# 桌面壳禁用图库操作依赖的确认框

Status: ready-for-agent
Blocked by: none

诊断包 03 实窗点击“仅删除这张”无删除结果；浏览器收到 confirm 事件后自动关闭，accept/dismiss 返回 No dialog is showing。源码 MainWindow.ConfigureWebView 设 AreDefaultScriptDialogsEnabled=false，未注册 ScriptDialogOpening 处理器。gallery-dialog 的删除/解除外部绑定及 gallery-trash-drawer 的清空必须 window.confirm 返回 true，因此全部静默不执行。不是项目或图片损坏。

GATE: Local Fix / Local Fix Only。MainWindow.cs 恢复标准脚本确认框；desktop-window-stage 测试核对 renderer 使用 confirm 时宿主有可响应的对话框通道，预算 25 行。页面仍仅允许 exact sidecar origin 导航，popup/权限/下载等现有策略不变；不自动替用户确认。修改前两文件保存在 rollback/017-native-confirmations。红测、.NET 编译及新诊断窗口中取消和确认两分支必须通过；随后验证删除→回收站→恢复，解除绑定与永久清理仅对自建夹具。原发行包不修改。
