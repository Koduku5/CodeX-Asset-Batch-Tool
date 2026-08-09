# 项目图库与图片返修

## 用户流程

图库入口位于主监听页当前项目标题右侧。打开后只读取当前所选项目的数据；切换项目会关闭图库，项目之间的图片、索引、队列、进度和锁不会混用。

- 主视图按资产展示瀑布流，每个资产只显示一张图库“当前版本”卡片。
- 可组合勾选角色、生物、群演、场景和道具，也可按资产 ID 或名称搜索。
- 点击卡片进入大图，使用时间线查看原图和全部返修版本，并可手动把任一版本设为图库当前版本。
- 列表只携带最多 160 字的 Prompt 摘要和可用状态。完整 Prompt 在打开具体图片版本时才按 `imageId` 加载，并可一键复制；历史图片无法可靠恢复 Prompt 时会明确标记为“重建”或“不可用”。
- 可单选或多选当前卡片提交返修。首版对整批图片使用同一条返修意见，每张图片分别作为自己任务的唯一参考图；不会把多张选中图片互相混作参考。

“设为当前版本”只更新图库的逻辑指针，不复制、覆盖或重命名正式资产文件。原有 canonical 文件继续位于 `输出/资产图/<角色|生物|群演|场景|道具>/<资产ID>_<名称>.png`，依赖该路径的现有流程不受图库选择影响。

## 来源与版本语义

图库收录三类已有结果：

- Codex 内置 ImageGen 的普通出图；新任务通过 worker receipt 保存实际使用的完整 Prompt。
- Infinite Canvas API 的普通资产出图；图片稳定落盘后写入精确 Prompt receipt。目录批量重绘不作为普通资产版本自动收录。
- canonical 资产目录中的历史 PNG；服务首次扫描时自动导入。若能与旧队列和完成进度匹配，则展示重建的 Prompt 和后端来源，否则标记为导入图片且 Prompt 不可用。

同一资产的图片以 `parentImageId` 组成版本关系。返修成功后创建新的 child 版本，原图和历史版本均保留；child 初始为“待审核”，不会自动成为 current。用户在大图中检查后，必须显式点击“设为当前版本”。

返修由 Codex 内置 ImageGen 执行，即使源版本来自 Infinite Canvas API 或历史导入。执行器只得到当前任务的单张 `sourceImage`、合成后的 `effectivePrompt`、目标路径和一次性 worker receipt；成功回执必须记录实际 Prompt，失败也必须经固定脚本回写。

## 项目内文件

```text
<projectRoot>/
├─ cache/
│  ├─ 图库/
│  │  ├─ receipts/<imageId>.json   # 不可变图片回执
│  │  ├─ index.json                # 可重建索引
│  │  └─ current.json              # 每个资产的逻辑 current 与已审核图片
│  ├─ 图片返修/
│  │  ├─ 队列.json                 # 追加式返修队列
│  │  ├─ 进度.json                 # 返修状态、重试与完成回执
│  │  ├─ worker-receipt.json       # 当前领取项的一次性 worker 回执
│  │  └─ .queue.lock               # 队列写锁
│  └─ .pipeline.lock               # 普通出图与返修共享的项目流水线锁
└─ 输出/资产图/
   ├─ <资产类别>/<资产ID>_<名称>.png      # canonical 文件，图库不替换
   └─ 返修/<资产类别>/<资产ID>/<imageId>.png
```

`cache/图库/receipts` 是事实来源，`index.json` 可由回执和已验证 PNG 重建。所有路径都必须位于已登记项目根内；图片、回执和队列使用指纹、原子写入及符号链接/目录联接检查。

## HTTP 契约

所有接口都要求合法的当前项目 ID 和固定格式的 `imageId`；不会接受网页传入绝对路径。

| 接口 | 方法 | 响应或动作 |
| --- | --- | --- |
| `/api/projects/<id>/gallery` | `GET` | 当前项目资产、版本摘要、Prompt 摘要和 current 指针；不返回完整队列或完整 Prompt。 |
| `/api/projects/<id>/gallery/<imageId>` | `GET` | 仅返回该项目内这一张图片的完整 Prompt、来源和可用状态。 |
| `/api/projects/<id>/gallery/<imageId>/content` | `GET` | 返回经回执与指纹验证的 PNG；支持 ETag。 |
| `/api/projects/<id>/gallery/<imageId>/current` | `POST` | 将该版本设为图库逻辑 current；请求体为空。 |
| `/api/projects/<id>/gallery/revisions` | `POST` | 用 `{ imageIds, instruction }` 建立 1–50 张图片的返修批次。 |

完整队列永远不通过网页接口返回。单图 Prompt 是刻意收窄的例外：只有项目作用域内的详情端点、精确 `imageId` 校验通过后才返回，列表和批量端点都不返回它。

## 桌面 native 交接边界

网页创建返修批次后，只把 `{ projectId, batchId }` 交给白名单 RPC `prepareGalleryImageRevision`。WPF 再用未注入 WebView 的 native token 调用：

`POST /desktop/projects/<id>/gallery-revisions/<batchId>/prepare-handoff`

sidecar 在服务端重新解析 canonical 项目根、软件级 ImageGen Skill 和批次状态，生成交接文本。绝对项目路径、Skill 路径和 worker payload 只在 native sidecar → WPF 边界流动，WPF 负责复制并派发到可见 Codex 任务；网页响应只得到脱敏的派发结果。交接端点要求 WebView 会话校验、精确 Origin 和 native token，且不接受请求体。

Codex 返修任务必须使用精确 `batchId` 逐项领取；不得读取完整图库或其他批次，不得覆盖源图/canonical 图，也不得自行设置 current。自动派发失败时，剪贴板仅作为同一受控交接文本的人工恢复通道。
