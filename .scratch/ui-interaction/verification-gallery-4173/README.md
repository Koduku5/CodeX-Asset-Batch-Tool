# 4173 同源演示页实际浏览器验收

目标：`http://127.0.0.1:4173/__demo/`。使用独立 headless Edge，不操作用户可见标签，不启动新服务。

- `check-queue.mjs`：真实队列 API、黑帽男子身份原文逐段比对、1130/1052/600 右工作区阅读器边界、普通查看与 Shift 选择分离、完整文档返回正式页后 fetch 重写清除。
- `check-gallery.mjs`：实际图库组件及 API、默认完整提示词与剪贴板全文比对、外部导入缺提示词、3张返修历史、选择底栏显隐、图库及图片详情的三个宽度、Motion 白色选中 pill 的计算样式。
- `inspect*.mjs`：初次定位记录。正式结果以 `*-result.json` 和上述两个 check 脚本最终运行结果为准。

脚本不调用生成、采用、删除或发布接口，仅 GET 请求、浏览、勾选以及复制演示提示词。图片为既有示例图片，文字为预写示例；不代表模型生成质量测试。网络日志只保存 URL 与状态，不保存会话令牌或响应中的项目资料。

初轮发现并向主线程报告：
1. 演示返修批次列表 GET 返回503，缺状态读取 supervisor。
2. 演示图库嵌套详情触发外层关闭，退回演示首页。
3. 演示缺 WorkbenchMotion，筛选选中 pill 不可见。
4. 外部导入造型用 style ID 读取版本返回404。

最终结果：主线程补齐 HTTP 投影 `c607afb` 后，同一 `check-gallery.mjs` 整轮通过。`gallery-result.json` 记录实际 GET URL、0 HTTP失败、0 pageerror、三个宽度的图库与详情边界、提示词精确复制、外部导入缺提示词、3张历史。

外部导入主图已等待图片完成解码后截图，图片与“这张导入图片未附带提示词。”同时可见。队列整轮在最新集成代码也通过，见 `queue-result.json`。返回正式页仅以只读 `/api/projects` 请求确认文档 fetch 隔离已清除；没有读取或更改任何真实项目明细。

图像证据以 `gallery-*`、`detail-*`、`external-no-prompt.png`、`revision-review.png`、`queue-reader-*` 为准；`gallery-failure.png` 是修复前的404定位记录，保留作问题追踪，不代表最终状态。所有 headless 浏览器均已关闭，无新端口或长期进程。
