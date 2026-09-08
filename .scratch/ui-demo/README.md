# 同源交互演示

入口：`http://127.0.0.1:4173/__demo/`。Vite 开发首页顶部提供“交互演示”链接；返回正式监听工作台使用完整页面导航，移除演示 document 的 fetch 范围。正式构建不启用此插件。

最新正式 `ProductionWorkbench`、`GalleryDialog`、返修审核、图片详情及预设组件直接复用，不复制旧的重要性/主体独立入口。黑帽男子与小明样例包含四项队列资产、真实歧义与原文证据、预写世界观和制作说明。图库含校服、礼服与独立外部导入图，校服有五个版本、三个待审结果；两张主图有明确示例提示词，外部导入图保持无提示词。

服务在第一次读取演示 API 时创建独占系统临时目录，使用真实审核/内容/图库 route 和服务。所有请求严格限制在 `/__demo/api/` 及两个演示项目，不代理到正式后端。图库 adapter 明确配置演示 baseUrl；工作台未提供注入点，因此仅演示 bootstrap 在加载组件前把其 fetch 绑定到演示命名空间。CSP 限制演示 API 连接路径。未知路径失败关闭。

没有监听新端口，没有模型执行器。世界观生成动作明确提示本演示使用预写内容；新返修或预设可登记隔离任务，但不会调用模型。现成衍生结果使用既有示例图片，仅验证位置和交互，不代表实际三视图生成。没有接入系统目录选择或正式导出目标。

运行中演示数据可修改；重启 Vite 后第一次打开将重新建立样例。临时目录留在系统 TMP 便于诊断，没有自动递归清理未完成的演示项目，也不会写入用户真实软件工作区。

验证（2026-09-08）：

- `npm run typecheck` 通过。
- Vite middleware 模式转换最新演示入口成功；验证未监听服务端口。
- `KA_PYTHON_RUNTIME=<既有项目venv> node .scratch/ui-demo/check.mjs` 通过，真实 fixture 路由证明四项完整队列含黑帽/小明、三项图库资产、五版本/三待审、明确提示词与无提示词导入、未知项目拒绝及生成动作不调用模型。测试自建临时树经过身份检查清理。日志 `.local/ui-demo-check.log`。
- 实际 4173 页面浏览验收由根代理统一服务后补充；这里不把模块转换等同于浏览验收。

补充：在进程环境中删除 `KA_PYTHON_RUNTIME` 后重新运行同一真实 fixture 检查，仍通过上述全部断言（`.local/ui-demo-no-python-env.log`）。样例初始化、图库与审核读取无需预置该变量；这不等于证明用户机器没有 Python，也未宣称 Excel 发布无需相应运行时。

开发入口固定占 24px，注入的开发样式同步扣减 `.command-root` 高度。演示 main 使用固定视口高度的 flex 布局，header 与通知不收缩，图库容器占剩余高度并设 min-height:0；避免标题与 workspace 图库高度叠加产生外层溢出。上述改动后 typecheck 再次通过。

实际浏览发现并修正：返修批次读取缺少 supervisor 返回 503，现注入仅解析隔离项目的状态 supervisor（禁止派发，不启动执行器）。检查增加图库 styles、revisions、derivation-batches、revision-history、derivation-presets 五个启动/审核/预设 GET，全部经真实 route 返回成功；仍未设置 KA_PYTHON_RUNTIME，日志 `.local/ui-demo-startup-check.log`。演示 workspace 的 onOpenChange 与正式 GalleryLauncher 一致保持空操作，仅显式返回按钮退出，避免详情 portal 打开时误退首页。后者等待浏览代理重验，不以接口检查代替焦点操作。
