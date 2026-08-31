# 项目图库与图片返修

## 用户流程

图库入口位于主监听页当前项目标题右侧。打开后只读取当前所选项目的数据；切换项目会关闭图库，项目之间的图片、索引、队列、进度和锁不会混用。

- 主视图按资产分页展示瀑布流，每个视觉资产只显示主图组的组当前版本；卡片读取按源图 SHA 派生的缩略图，只有大图详情才读取原始 PNG。
- 可组合勾选角色、生物、群演、场景和道具，也可按资产 ID 或名称执行服务端搜索。
- 点击卡片进入大图，时间线分页加载原图和返修版本，并可手动把任一版本设为图库当前版本。分页绑定索引代际；版本在翻页期间变化时会从第一页重新同步，不会静默漏项。
- 资产列表和可重建索引只携带展示所需元数据。完整 Prompt 与返修意见在打开具体图片版本时才按 `imageId` 从不可变 receipt 加载，并可一键复制；历史图片无法可靠恢复 Prompt 时会明确标记为“重建”或“不可用”。
- 可单选或多选当前卡片提交返修。首版对整批图片使用同一条返修意见，每张图片分别作为自己任务的唯一参考图；不会把多张选中图片互相混作参考。

“设为当前版本”只选择主图组内一个既有、可用的历史版本，不创建额外图片版本。服务端在同一可恢复事务中切换逻辑 current，并把该版本的不可变 blob 同步到主图组稳定输出路径 `输出/资产图/<角色|生物|群演|场景|道具>/<资产ID>_<名称>.png`；receipt/blob 仍是版本事实来源，输出主图只是 current 的副本。

## 来源与版本语义

图库收录三类已有结果：

- Codex 内置 ImageGen 的普通出图；新任务通过 worker receipt 保存实际使用的完整 Prompt。
- Infinite Canvas API 的普通资产出图；图片稳定落盘后写入精确 Prompt receipt。目录批量重绘不作为普通资产版本自动收录。
- canonical 资产目录中的历史 PNG；服务首次扫描时自动导入。若能与旧队列和完成进度匹配，则展示重建的 Prompt 和后端来源，否则标记为导入图片且 Prompt 不可用。

每个视觉资产在首次登记普通生成图片时建立唯一、稳定的主图组。每个 primary 图片版本都显式归属于该组；主图组分别保存组当前版本和历史版本，未被选为当前主图的普通生成结果仍是该组历史，不能仅因“非当前”被解释为衍生图。同一组内的图片继续以 `parentImageId` 表达版本来源；返修成功后创建新的 child 版本，原图和历史版本均保留。

任一已有图片版本都可作为指定用途的衍生来源。每个 `assetKey + purpose` 对应一个稳定、独立的 derived 图组；首个成功结果成为该组 current，后续返修必须从该组内的版本发起，并把不可变 child 追加到同组历史、自动推进该组 current。不同用途的 current 与历史互不混用。derived 版本不能成为主图组 current，也不能改变 canonical 稳定输出；普通“设为当前版本”入口对 derived 版本关闭失败。这里不引入“交付图片”状态，也不改变主图组的审核或显式切换语义。

衍生创建和组内返修都要求 32 位小写十六进制 `requestId`。同一请求与同一目标重放返回持久队列中的原结果，即使进程已重启或图库源暂时不可读；同一请求绑定不同来源、预设或目标组时返回冲突。已绑定外部图片把绑定后的有效资产身份写入耐久任务，因此首次回执、跨进程重放与最终 Gallery receipt 使用同一个目标组。derived current 按耐久队列中的任务顺序推进，不把墙钟时间或随机 `imageId` 当作发布授权；服务内直接登记会在同一串行事务中显式推进。receipt-only 恢复只接受同组 revision 谱系；缺少队列顺序的合法单链可由唯一叶节点恢复，无法证明先后的分叉会关闭失败。队列、receipt、blob、每组 current 与恢复索引继续使用图库现有原子写入、跨进程独占发布和完整性验证协议，不建立旁路状态。

删除单个版本时，`branch` 范围包含该版本的全部来源后代，`asset` 范围包含该视觉资产的全部 primary/derived 版本；任何版本都不会因删除而移动到另一组。回收记录逐版本保存 `assetKey`、`groupId`、`purpose`、`versionId`、父/来源版本和删除前 current 身份，并保存受影响主图组的稳定输出路径。恢复先用不可变 receipt 复核这些身份，再把版本投影回原组；已有组 current 保持唯一，恢复的 derived 版本作为同组历史返回，不重放“新返修自动推进 current”。只有整个组被删除时，恢复才用删除前的组 current 重建该组。

删除/恢复通过排他 lifecycle publication 记录串行提交 trash、组 current/index、source cleanup 与稳定输出；进程退出后按 trash 提交点前滚或回滚，receipt/blob 仍不可变。回收状态与恢复日志同时保存待删除 source/稳定输出的完整文件身份 token；恢复只删除或替换仍与该 token 一致的文件，同字节但由其他写入者替换的文件也会失败关闭。稳定输出替换复用 shared exclusive publication，在分离旧输出、安装候选、验证 PNG 与回滚的每一步核对精确身份。所有 Gallery 读写入口还共享 `.mutation.lock` 的跨进程短租约，防止 register、set-current 与 lifecycle writer 基于彼此的过期索引交错提交。

shared exclusive publication 只负责独占创建与验证 namespace，不自行生成随机业务回滚文件；Windows 的可恢复 Gallery 发布先把 blob 独占复制到私有 candidate 并持久化精确身份，再用无覆盖 move 安装该 candidate，不把直接复制 final target 当作可恢复所有权。Gallery lifecycle journal 负责记录确定性的 retract path、公开 target identity、被移动文件 identity，以及 `prepared`、`acquiring`、`moved`、`deleted`、`restored` 阶段。target→retract、精确删除和无覆盖还原的每个窗口都可在重启时按 journal 重放。若 retract 原子夺取到的是并发写入者文件，系统将其无覆盖还原并把 output publication 降级为只清理仍可证明属于本事务的 candidate/backup；逻辑删除继续收敛，外部 delivery 原样保留。candidate reset 遇到未登记的既有路径时不凭公开 reservation token 认领文件，而是保留未知路径并持久化新的 candidate path、token 与独占创建所得文件身份。

每份 v2 receipt 都绑定 `.ka/state/gallery/blobs/<sha256前两位>/<sha256>.png`。blob 在 receipt 发布前由来源文件独立复制、同步并校验，不与正式输出建立硬链接；receipt 后续只引用这个不可变副本。`outputPath` 仅记录交付来源，交付文件被覆盖、移动或删除不会改变图库版本。旧 v1 receipt 在原输出仍可验证时会懒迁移；缺失或损坏的版本保留在谱系中并显示完整性诊断，不会级联隐藏后代。

返修由 Codex 内置 ImageGen 执行，即使源版本来自 Infinite Canvas API 或历史导入。选择源图时得到的 SHA-256、字节数和项目根身份会随请求进入队列，并在队列原子提交、领取和完成前复核；同路径文件或项目根在窗口内变化时会拒绝旧请求。执行器只得到当前任务的单张 `sourceImage`、合成后的 `effectivePrompt`、目标路径和一次性 worker receipt；成功回执必须记录实际 Prompt，失败也必须经固定脚本回写。

## 项目内文件

```text
<projectRoot>/
├─ cache/screenplay/.runtime/locks/
│  └─ pipeline.json                # 普通出图与返修共享的项目流水线锁
├─ .ka/
│  └─ state/
│     ├─ gallery/
│     │  ├─ receipts/<imageId>.json   # 不可变图片回执
│     │  ├─ blobs/<sha前两位>/<sha>.png # 内容寻址的不可变图库图片
│     │  ├─ thumbnails/v1/<sha前两位>/<sha>-w384.png      # 可丢弃缩略图缓存
│     │  ├─ thumbnails/v1/<sha前两位>/<sha>-w384.png.json # 绑定源图与缩略图 SHA 的缓存凭证
│     │  ├─ index.json                # metadata-only 可重建索引
│     │  ├─ current.json              # primary/derived 图组注册、每组 current、主图稳定输出路径与已审核图片
│     │  ├─ current-operations/       # 设为 current 的不可变幂等操作回执
│     │  ├─ current-publication.json  # 仅在切换中的输出/current 恢复日志
│     │  ├─ trash-state.v1.json       # 保留 asset/group/purpose/version/source lineage 的回收状态
│     │  ├─ lifecycle-publication.v1.json # 删除/恢复跨 trash、组状态与输出的排他恢复记录
│     │  ├─ trash-purges/<deletionId>.json # 永久清理的不可变计划与终态恢复记录
│     │  └─ .mutation.lock             # Gallery 公共读写入口的跨进程短租约
│     └─ image-revisions/
│        ├─ 队列.json                 # 追加式返修队列
│        ├─ 进度.json                 # 返修状态、重试与完成回执
│        ├─ supervisor.json           # 可恢复的批次调度状态机
│        ├─ worker-receipt.json       # 当前领取项的一次性 worker 回执
│        ├─ .queue.lock               # 队列写锁
│        └─ .supervisor.lock          # supervisor 短事务锁
└─ 输出/资产图/
   ├─ <资产类别>/<资产ID>_<名称>.png      # 主图组稳定输出路径，随显式 current 同步
   └─ 返修/<资产类别>/<资产ID>/<imageId>.png
```

`.ka/state/gallery/receipts` 与内容寻址 blob 是事实来源，`index.json` 只保存列表/谱系元数据，可由回执和已验证 blob 重建，且不会复制完整 Prompt。所有路径都必须位于已登记项目根内；图片、回执和队列使用指纹、原子写入及符号链接/目录联接检查。

## HTTP 契约

所有接口都要求合法的当前项目 ID 和固定格式的 `imageId`；不会接受网页传入绝对路径。

| 接口 | 方法 | 响应或动作 |
| --- | --- | --- |
| `/api/projects/<id>/gallery?limit=&offset=&types=&query=&refresh=` | `GET` | 服务端分页、类型筛选和搜索后的资产摘要；`refresh=1` 强制发现外部 worker 新回执，不返回完整 Prompt。 |
| `/api/projects/<id>/gallery/assets/<assetId>/versions?limit=&offset=&generation=` | `GET` | 分页返回单个资产的版本元数据；后续页绑定首屏 generation，索引变化时返回冲突并要求重新加载。 |
| `/api/projects/<id>/gallery/assets/<assetId>/groups` | `GET` | 返回视觉资产的显式 primary 与各用途 derived 图组摘要、用途、各组 current 和历史数量。 |
| `/api/projects/<id>/gallery/groups/<groupId>` | `GET` | 返回一个 primary 或 derived 图组详情，分别给出该组 current 与同组历史版本。 |
| `/api/projects/<id>/gallery/groups/<groupId>/current` | `GET` | 只返回该组的显式 current 指针与当前图片版本，不加载历史。 |
| `/api/projects/<id>/gallery/<imageId>` | `GET` | 仅返回该项目内这一张图片的完整 Prompt、来源和可用状态。 |
| `/api/projects/<id>/gallery/<imageId>/content` | `GET` | 返回经回执与指纹验证的 PNG；支持 ETag。 |
| `/api/projects/<id>/gallery/<imageId>/thumbnail` | `GET` | 返回最长边 384px 的 SHA 绑定缩略图；支持 ETag 和 immutable 缓存。 |
| `/api/projects/<id>/gallery/<imageId>/current` | `POST` | 用 `{ requestId }` 将同一主图组内可用的 primary 历史版本设为 current，并原子同步稳定输出；同一请求可安全重放，derived 版本失败关闭。 |
| `/api/projects/<id>/gallery/derivations` | `POST` | 用 `{ imageIds, presetId, requestId }` 从任意已有版本创建指定用途衍生结果；v2 回执的 `targets[]` 逐项声明 `sourceImageId`、新 `imageId`、稳定 `groupId` 与 `purpose`。 |
| `/api/projects/<id>/gallery/groups/<groupId>/revisions` | `POST` | 用 `{ imageId, instruction, requestId }` 在既有 derived 图组内追加返修；源版本必须属于该组，v2 回执绑定 `groupId`、`purpose` 与 `sourceImageId`。 |
| `/api/projects/<id>/gallery/revisions` | `POST` | 用 `{ imageIds, instruction }` 建立 1–50 张图片的持久返修批次。 |
| `/api/projects/<id>/gallery/revisions` | `GET` | 从新到旧列出持久返修批次及等待、派发、运行、审核或失败状态。 |
| `/api/projects/<id>/gallery/revisions/<batchId>` | `GET` | 查询单个返修批次状态与项目计数。 |
| `/api/projects/<id>/gallery/revisions/<batchId>/redispatch` | `POST` | 在 supervisor 明确允许时重置派发租约并人工重新派发；请求体为空。 |

完整队列永远不通过网页接口返回。单图 Prompt 是刻意收窄的例外：只有项目作用域内的详情端点、精确 `imageId` 校验通过后才返回，列表和批量端点都不返回它。

## 返修批次 supervisor

创建批次只负责原子追加队列和持久化 supervisor 记录，不以一次桌面 RPC 的成功代表整批完成。状态机为 `queued → waiting_idle → dispatched → active → review/failed`：普通流水线、前序返修批次或共享 `cache/screenplay/.runtime/locks/pipeline.json` 占用时进入等待；桌面派发失败或未领取的租约按有界退避回到可派发状态；进程重启会从队列、进度、锁和 supervisor 文件重建状态。达到自动派发上限会明确进入 `failed`，不会形成不可见的永久搁置批次。

UI 在图库关闭后仍可轮询批次面板，显示等待原因并提供受控的“重新派发”。自动派发只处理 `queued && canDispatch`；`active` 批次即使长时间没有进度也不会自动恢复，以免两个 ImageGen worker 复用同一 durable claim。只有用户确认、supervisor 返回 `canRedispatch=true` 后才使用 `--resume` 人工恢复。

## 桌面 native 交接边界

网页创建返修批次后，只把 `{ projectId, batchId }` 交给白名单 RPC `prepareGalleryImageRevision`。WPF 再用未注入 WebView 的 native token 调用：

`POST /desktop/projects/<id>/gallery-revisions/<batchId>/prepare-handoff`

sidecar 在服务端重新解析 canonical 项目根、软件级 ImageGen Skill 和批次状态，生成交接文本。绝对项目路径、Skill 路径和 worker payload 只在 native sidecar → WPF 边界流动，WPF 负责复制并派发到可见 Codex 任务；网页响应只得到脱敏的派发结果。交接端点要求 WebView 会话校验、精确 Origin 和 native token，且不接受请求体。

Codex 返修任务必须使用精确 `batchId` 逐项领取；不得读取完整图库或其他批次，不得覆盖源图/canonical 图，也不得自行设置 current。自动派发失败时，剪贴板仅作为同一受控交接文本的人工恢复通道。
