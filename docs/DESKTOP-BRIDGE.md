# Desktop Bridge Contract

## 原则

WebView 只拿到项目 ID 和受控 DTO，不拿绝对路径、凭据、完整队列、锁令牌或进程控制能力。图库列表不返回完整 Prompt；只有当前项目内、按精确 `imageId` 查询的单图详情端点可以返回该图 Prompt。所有正式写入都通过固定业务接口完成；不存在 `execute(command)`、`writeFile(path)` 或任意参数脚本入口。

桌面宿主是 .NET 10 WPF + WebView2，不是 WinForms。WebView 中运行 React 19 + Vite 8 构建产物，使用 Tailwind CSS 4、仓库内 shadcn 风格组件、Radix UI 交互原语和 Lucide 图标。上述前端实现不会扩大 Bridge 权限。

## WebView JSON-RPC

```js
window.kaDesktopBridge = {
  selectProject({ projectId, expectedRevision }),
  openProjectDirectory({ projectId, kind }),
  openApiBatchSettings({ projectId, ...configuration }),
  loadApiCatalog({ projectId, baseUrl, username, password }),
  selectApiDirectory({ purpose }),
  startApiBatch({ projectId, operation, ...configuration }),
  getApiBatchStatus({ projectId }),
  prepareBuiltinImagegen({ projectId }),
  prepareGalleryImageRevision({ projectId, batchId }),
  authorizeCodex(),
  setStudioDrawerOpen({ open, width? }),
  saveJsonFile({ suggestedName, jsonText })
};
```

- `projectId` 必须是已登记隔离项目的稳定 ID。
- `kind` 只能是 `project` 或 `output`。
- API 登录、项目/模型目录、目录选择、启动和状态查询只接受固定字段；密码、JWT 和绝对目录不会通过普通网页接口返回或写入项目文件。目录选择只向 WebView 返回有界、不透明的临时 selection token，正式启动时由 .NET 换回已选绝对路径。
- `openApiBatchSettings` 是旧客户端兼容入口，只校验配置并返回 deprecated 回执，不再绕过 supervisor 启动脚本。
- `prepareBuiltinImagegen` 返回脱敏调度回执；包含 canonical 项目根和软件级 Skill 路径的交接文本只进入 .NET 调度器或失败恢复剪贴板。
- `prepareGalleryImageRevision` 只接受固定格式的 `projectId` 与 `rev-batch-<32位小写十六进制>`；返回复制/派发状态，不把交接文本、项目路径、图片路径或 Prompt 暴露给 WebView。
- `authorizeCodex` 只尝试打开 Codex App；剧本 Agent 的内置 CLI 登录由受控 `/api/codex-agent/authorize` 接口启动，两种授权路径不能互相冒充。
- `saveJsonFile` 对 JSON 文本和文件名设有上限，只能由用户在系统保存对话框中选择目标，并使用同目录原子替换。
- `setStudioDrawerOpen` 的 `open` 必须是布尔值；`width` 可省略，提供时必须是 240–960 之间的有限数字。省略宽度时 WPF 使用 760。
- 成功打开返回 `{ ok: true, data: { open: true, expandedBy } }`；成功关闭返回 `{ ok: true, data: { open: false, restored } }`。返回值不包含窗口句柄、屏幕坐标或其他系统信息。

## Prompt Studio 窗口扩展

桌面版打开 Prompt Studio 时，WPF 会先保存窗口的边界和 `WindowState`，再按请求宽度扩展宿主窗口：

1. 优先保持窗口左边界不变，从当前窗口右侧向外增宽；
2. 如果显示器右侧工作区不够，才向左补足剩余宽度；
3. 总宽度不会超过当前显示器工作区，重复打开不会重复累加；
4. 关闭抽屉时恢复打开前的位置、尺寸和最大化/普通状态。

因此桌面版抽屉使用新增的真实窗口空间，不是向内覆盖或压缩原主窗口。普通浏览器预览没有此 RPC，会自动降级为网页覆盖层。

## 双令牌

- WebView token：由 .NET 注入同源 HTTP 请求，用于普通 `/api/`、`/health`、`/shutdown` 和桌面端点的第一层校验。
- Native token：仅保存在 .NET 与 Node sidecar 进程环境中，不注入 WebView。`POST /desktop/projects/<id>/prepare-imagegen-handoff` 和 `POST /desktop/projects/<id>/gallery-revisions/<batchId>/prepare-handoff` 必须同时通过两枚令牌和精确 Origin 校验。

错误响应不得包含交接文本、绝对路径、Skill 路径、队列项或 Prompt。

## 业务 HTTP

| 接口 | 方法 | 用途 |
| --- | --- | --- |
| `/api/projects` | `GET` / `POST` | 列出或新建隔离项目。 |
| `/api/projects/<id>/screenplay` | `PUT` | 导入一个 TXT/DOCX 剧本。 |
| `/api/projects/<id>/tasks` | `POST` | 启动固定白名单任务。 |
| `/api/projects/<id>/tasks/<taskId>` | `GET` | 读取脱敏、有界任务状态。 |
| `/api/projects/<id>/workbench/snapshot` | `GET` | 读取当前项目生产快照。 |
| `/api/projects/<id>/stage-timings` | `GET` / `PUT` | 读取或串行、原子持久化阶段计时。 |
| `/api/projects/<id>/pending-assets` | `GET` | 读取待确认资产及来源/世界观/revision 快照。 |
| `/api/projects/<id>/pending-assets/resolve` | `POST` | 暂存、撤销或正式应用人工决定。 |
| `/api/projects/<id>/agent-chat/*` | `GET` / `POST` | 读写项目隔离的 Agent 会话与提案确认状态。 |
| `/api/projects/<id>/references` | `GET` | 列出当前项目参考图摘要。 |
| `/api/projects/<id>/references/<style>/<sheet>` | `PUT` | 按固定风格/类别导入参考图。 |
| `/api/projects/<id>/references/<refId>` | `DELETE` | 删除当前项目参考图。 |
| `/api/projects/<id>/builtin-batch` | `GET` / `POST` | 读取或保存正式内置批次。 |
| `/api/projects/<id>/imagegen-handoff` | `GET` | 返回无路径的 ImageGen 交接就绪状态。 |
| `/api/projects/<id>/gallery` | `GET` | 返回当前项目图库资产、版本摘要和有界 Prompt 预览；不返回完整 Prompt 或队列。 |
| `/api/projects/<id>/gallery/<imageId>` | `GET` | 仅返回当前项目内这一张图片的 Prompt 详情和来源。 |
| `/api/projects/<id>/gallery/<imageId>/content` | `GET` | 返回经回执与指纹验证的 PNG 内容。 |
| `/api/projects/<id>/gallery/<imageId>/current` | `POST` | 更新图库逻辑 current，不替换 canonical 输出文件。 |
| `/api/projects/<id>/gallery/revisions` | `POST` | 用图片 ID 列表和统一意见创建受控返修批次。 |
| `/api/prompt/status` | `GET` | 返回 Catalog 指纹、版本与分支摘要。 |
| `/api/prompt/resolve` | `POST` | 解析模板和已选条件分支。 |
| `/api/prompt/condition-modules/validate` | `POST` | 校验一个条件分支模块。 |
| `/api/prompt/condition-modules/<id>` | `PUT` / `DELETE` | 使用 Catalog CAS 保存或删除正式分支。 |
| `/desktop/prompt-preset-state` | `GET` / `PUT` | 读取或原子保存桌面预设状态。 |
| `/desktop/projects/<id>/api-catalog` | `POST` | 使用进程内凭据读取无限画板项目和模型。 |
| `/desktop/projects/<id>/start-api-batch` | `POST` | 经项目空闲锁和唯一 supervisor 启动 API 批次。 |
| `/desktop/projects/<id>/api-batch-status` | `GET` | 按 job ID 读取批次状态。 |

图库接口按项目和 `imageId` 校验归属。完整队列永不返回网页；单图 Prompt 详情是有意收窄的例外，列表、返修批量请求和图片内容响应均不携带它。

这些接口已经为项目列表与创建、剧本导入、流水线任务、生产快照、阶段计时、待确认资产、Agent 会话、参考图、内置批次、提示词解析、正式分支、ImageGen 交接和 Infinite Canvas API 批次提供真实后端能力。API 凭据只在桌面进程和受控子进程中短暂存在；任务由 `api-batch-supervisor.mjs` 统一持有 job ID、状态和同项目互斥，旧配置 RPC 不再直接启动无头脚本。

## 前端本机配置

预设卡片是 Prompt Studio 开发者工作台的桌面业务状态，不新增通用文件系统 RPC：

- 支持重命名、删除、导出和一次选择多个文件导入；
- 预设按名称或稳定 ID 检测冲突，分支按稳定 ID 检测冲突；
- 有冲突时先显示覆盖确认，取消不会写入任何导入内容，确认后才覆盖本机版本；
- 删除预设卡片只删除本机工作台预设，不会隐式删除正式 Prompt Catalog 分支；正式分支删除仍走带 Catalog 指纹的业务接口。
- 完整预设状态由 sidecar 校验统一 schema 后原子写入软件根的版本化 JSON；前端加载和导入使用编辑 generation，旧异步响应不能覆盖用户的新编辑。该本机状态没有跨进程 CAS，默认依赖桌面单实例边界；正式共享 Catalog 另用 fingerprint CAS。

标准界面动效默认开启；用户可切换“减少动效”，使动画与过渡缩短到近乎即时。动效等可丢失偏好可以保存在 WebView 本机存储中；预设、项目批次字段、计时和任务状态不得只保存在 WebView。

## 固定项目任务

允许动作：

- `environment-check`
- `split`
- `analyze-screenplay`
- `build-world-overview`
- `complete-asset-visual-specs`
- `validate-and-build-workbook`
- `build-scoped-workbook`
- `build-builtin-queue`
- `classify-prompt-branches`
- `finalize-after-confirmation`
- `run-full-pipeline`

领取图片和生成图片不是 SDK task action。`claim-next-builtin-image` 与 `generate-next-builtin-image` 必须拒绝。

流水线编排固定在宿主代码中，不再伪装成一套 `ka-script-pipeline` Skill。需要模型语义的回合只读取注册表列出的原生 Skill：分集提取使用 `ka-episode-asset-analysis`，跨集召回使用 `ka-cross-episode-identity-recall`，身份与视觉形态分组使用 `ka-asset-identity-visual-resolution`，世界观总览使用 `ka-world-overview-synthesis`，视觉规格使用 `ka-asset-visual-specs`；分类仍使用固定宿主 Prompt。所有回合均以 read-only sandbox 运行，需要落盘的分页、分析、规格、匹配和进度由固定 bridge/脚本按 schema、指纹和事务协议提交。项目根中的 `SKILL.md` 不在软件 Skill 注册表内，因此不会加载。`classify-prompt-branches` 先建立受控候选，Agent 只返回候选稳定 ID，服务端校验后原子写入匹配并重建最终队列。

## ImageGen 交接

```text
WebView 点击
  → GET 安全状态
  → JSON-RPC prepareBuiltinImagegen(projectId)
  → .NET 使用 native token 请求 sidecar
  → sidecar 只读复核队列/批次/进度/锁及公共 Skill SHA-256
  → .NET 建立新的可见 Codex 任务并提交精确交接文本
  → 深链或提交失败时才复制到剪贴板供人工恢复
  → ka-builtin-imagegen Skill 每次 claim 一项、调用内置 image_gen、回写一项
```

.NET、Node sidecar、Codex SDK 和浏览器都不得调用或模拟内置 `image_gen`，也不得在交接前 claim、建锁、改进度。只有新的可见 Codex 任务具备工具能力。

## 图库返修交接

```text
WebView 创建返修批次
  → POST /api/projects/<id>/gallery/revisions（imageIds + 统一意见）
  → JSON-RPC prepareGalleryImageRevision(projectId, batchId)
  → .NET 使用 native token 请求受保护的 prepare-handoff
  → sidecar 复核项目、批次状态、canonical 项目根和软件级 Skill
  → 仅向 .NET 返回完整 handoffText
  → .NET 复制并派发到可见的 `返修｜<项目ID>` Codex 任务
  → Skill 按精确 batchId 逐项领取；每项只使用其 sourceImage 作为唯一参考图
```

受保护端点为 `POST /desktop/projects/<id>/gallery-revisions/<batchId>/prepare-handoff`，请求体必须为空。绝对项目根、Skill 路径和 worker payload 只存在于 native sidecar → WPF 边界；WPF 返回 WebView 的仅是 `projectId`、`batchId`、剪贴板状态和脱敏派发结果。

每个返修任务写入独立 child 图片与不可变图库回执，初始为待审核；执行器不得覆盖源图或 canonical 图，也不得自行改变图库 current。自动派发失败时，剪贴板仅用于恢复同一受控交接文本。

## 多项目

每个项目拥有独立剧本、Cache、输出、运行时快照、队列和锁。剧本最终替换、pending 决策、流水线动作和 API 批次都进入同项目协调边界；同一项目不会在修改源剧本时同时提交旧分析或交付物。不同项目可以并发分析、制表、建队或由不同可见 Codex 任务出图。项目卡切换仅改变当前视图，后台轮询和阶段计时继续更新。

## 永久禁止

- 网页提交绝对路径、命令、脚本路径、模型覆盖、API 凭据或锁参数。
- 网页读取 handoffText、完整队列、整批 Prompt 或参考图磁盘路径；单图 Prompt 只能经当前项目的精确 `imageId` 详情端点读取。
- SDK Agent 调用 `image_gen`、领取内置图片任务或伪造完成回执。
- 导入同名预设或冲突分支时未经用户确认覆盖。
- 通过通用 shell、任意文件读写或任意网络桥实现业务动作。
