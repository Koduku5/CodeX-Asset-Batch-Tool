# Ticket 01 验收记录

日期：2026-09-08。实现提交：`45201d7`。

## 结果

- `npm run typecheck`：通过。
- `npm run build`：通过；保留既有大 chunk 提示，没有构建错误。
- `node --test tests/multi-season-projects.test.mjs tests/workbench-command-center-state.test.mjs`：29 项通过。包括运行中项目禁止转换、整项目删除核对全部运行成员、单季删除保留系列与历史、迁移内容保留及已有导航/生产状态契约。
- `check.mjs`：真实 Edge headless 通过。挂载真实 `WorkbenchCommandSidebar`，管理与导航回调使用明确的隔离样本，不请求或修改用户项目。
- 浏览器检查：父项目折叠不改变工作区；具体季/目的地切换；重命名传递目标项目 ID；添加季传递系列 ID；运行季禁止删除和修改季号；新建与导入回调；ArrowRight 展开、Escape 关闭管理对话框后回到触发按钮；1291/1052/820 宽度长名字不挤走操作；减少动态效果；无页面异常。
- 第一轮截图发现嵌套 grid 子项最小宽度导致季行溢出，已补 `min-width: 0` 并将浏览器断言加强为侧栏边界检查，复跑通过。

截图：[1291](sidebar-1291.png)、[1052](sidebar-1052.png)、[820](sidebar-820.png)。人工查看截图确认季号、菜单及展开箭头同行，长名称可截断。

## 复跑

在仓库根目录执行 `node .scratch/ui-interaction/verification01/serve.mjs`，服务仅监听隔离端口 4221。

准备本机 Playwright 安装后执行：

```powershell
node .scratch/ui-interaction/verification01/check.mjs C:/path/to/playwright/index.mjs
```

脚本使用本机 `msedge` channel，自动打开隔离 fixture 页面并退出浏览器。不会安装/变更项目依赖或请求生产生成器。`sidebar.tsx` 中样本状态有意模拟运行/空闲，用于检查 UI 操作范围；服务器运行约束由上述服务测试覆盖。长批次实际派发、切季期间生产进度保留的全应用联合链路仍由 15 验收；本票未修改批次执行器、生成配置或取消接口。

## 接线与边界

普通项目和季级删除继续使用原项目删除确认与服务；整系列删除继续使用原多季删除确认并列出影响季。管理对象从点击行捕获，无须改变当前监听选择。删除非当前项目时保留当前快照；实际删除对象是否可操作仍由服务复核。图库入口没有移动，供 03 接续。
