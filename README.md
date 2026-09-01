# KA Asset Batch

KA Asset Batch 是面向剧本资产生产的 Windows 桌面软件。它把项目管理、剧本拆分、资产分析、世界观汇总、Excel 制表、提示词路由、参考图、批量队列和出图交接放在同一个窗口中；Prompt Studio 是其中的开发者工作台，不是另一套独立软件。

当前版本：`2.0.0`。支持 Windows 10/11 x64。

`2.0.0` 接通剧本资产全链路：剧本切分、并发候选提取、逐块归并、人工审核、世界观、制作说明、当前正式资产 JSON 与最终 Excel 形成可暂停、继续、取消和崩溃恢复的上游流水线；Prompt Studio 再以当前正式资产 JSON 为唯一资产来源建立正式出图队列。主监听页保留六张阶段卡，等待批次区域按阶段展示进度，完成及外部表跳过阶段停止动效；Codex SDK 授权和任务日志位于默认收起的右侧栏。

`1.2.3` 修复“开始下一批”在配置未变化时仍重新启动提示词分支任务的问题：分类缓存完全匹配时直接复用已校验结果建立新的增量队列，不再唤起 Codex SDK；任一资产、Prompt、参考图或分支合同变化时仍只对失效项目重新判断。同时将内置 Codex SDK/CLI 更新至正式版 `0.149.1`，并移除应用对共享模型缓存写入版本的错误提前拒绝；缓存版本不一致时由内置 Codex 按官方缓存失效规则刷新，不再阻断提示词分支任务。

`1.2.2` 修复应用启动或任务轮询时重复创建出图调度会话的问题：同项目、同通道优先复用受管控制会话，新任务先进入持久化邮箱，并在控制会话成功接管后才确认移除派发票据；派发异常时可安全重试。升级后启用新一代受管会话池，旧会话不能写入新任务。

`1.2.1` 新增当前项目图库外部图片导入、资产绑定/改绑/解绑、外部图片衍生，以及所有图片来源的版本删除与 7 天项目回收站。普通出图、图库返修和图库衍生现在使用三个可并行的四路会话池，并复用调度与 Worker 会话；统一的落库恢复会优先抢救已经生成的图片。删除最后一张有效主图后，下一个增量批次会优先补齐该缺图资产；只删历史版本或仍有有效备用主图时不会重复生成。

`1.2.0` 明确拆分“开始下一批”和“重新判断并从头重建”：增量批次跳过已有有效成品并获得独立额度，重建批次从所选范围第一项重新生成，旧图保留在图库历史，新图成功后成为当前版本。取消与重建采用持久化的 60 秒安全收尾和旧会话写入隔离；图库返修、衍生任务改由桌面后台协调器自动派发，页面关闭后仍可与普通出图并发运行。

`1.1.7` 将普通出图、图库返修和图库衍生统一到票据绑定的确定性 Worker 网关，杜绝并发 Worker 因自然语言判断错误而跨入另一工作池；票据校验、项目工作区复制、软件 Skill 完整性和 Release 必备文件使用同一合同，安装器输出在成功构筑后只保留当前版本及其校验清单。

`1.1.6` 修复外部资产表注册时的伪流水线状态、任务 scope 校验报错与主线程解析卡顿；兼容当前 Codex ImageGen 会话证据结构，增强出图及图库返修的落库重试、恢复与诊断；覆盖升级时会先清理旧版程序 Payload，再安装新载荷，同时保留 `workspace` 与 `.local` 用户数据。

`1.1.5` 收紧发布版自包含合同：安装版只能使用自身 Payload 中的 engine、Sidecar、Node 和 Python，不能与开发目录或旧环境混装；同时清理重复构筑环境并修复 npm 10 lockfile，使源码、Release 与安装包可重复校验。

`1.1.4` 修复安装版外部资产表注册链路：强制使用安装包自带 Excel 解析依赖，兼容已建立的 v5 队列重新注册，贯通季级外部资产 ID 的内置出图、图库和返修身份，并增加发布态注册冒烟验证、队列容量保护及可关联诊断编号的持久日志。

## 1. 用户快速开始

### 1.1 前置条件

- Windows 10/11 x64。最近一次完整发行样本的程序目录约 1.43 GB，建议安装前至少留出 2 GB 可用空间；项目剧本、Cache、Excel、图片和 WebView2 用户数据会另外占用空间。
- 安装版已内置 .NET、Node.js、Python、`@oai/artifact-tool` 和 Codex CLI，不需要用户另外安装这些运行时。
- 使用剧本分析 Agent 前，需要从软件内启动内置 Codex CLI 登录，并在浏览器中完成 Codex 授权；后续启动会复用本机登录状态。
- 使用 Codex 内置 ImageGen 交接时，需要安装并登录 Codex App。Codex App 负责用户可见的出图任务和 `image_gen` 执行，不为本软件提供 Node、Python 或 Excel 运行时。
- 安装程序会在缺失时安装 Microsoft Edge WebView2 Runtime。
- 使用 Infinite Canvas API 时，需要该服务的有效账号；账号密码和登录令牌只保留在本次软件进程内，不写入项目文件。

### 1.2 安装

运行 `KA-Asset-Batch-Setup-2.0.0.exe`。安装程序默认优先选择 `D:\KA Asset Batch`；没有 D 盘时使用当前用户的 LocalAppData，也可以在安装向导中改到其他有足够空间的目录。

安装包包含：

- .NET 10 自包含 WPF 桌面壳；
- React 生产页面；
- 完整的 Node.js 与 Python 运行时；
- Excel 制表所需的 `@oai/artifact-tool` 及其依赖，以及 Python 侧的文档、图片和正式资产引擎依赖；
- 锁定版本的 Node sidecar 生产依赖，包括 Codex SDK、Codex CLI 和 Windows x64 Codex 可执行文件；
- 正式流水线、Prompt Catalog 和软件级 Skills；
- WebView2 官方引导程序。

最近一次完整发行验证的程序目录约为 1.43 GB（Windows 显示约 1.33 GiB）；精确文件数、字节数和 SHA-256 以每次构建生成的 `release-manifest.json`、`update-manifest.json` 和 `SHA256SUMS.txt` 为准。安装程序本身经过压缩，大小不等于安装后的占用，项目数据和运行缓存也不包含在这个数字内。

用户首次启动时不会执行 `npm install` 或 `pip install`，也不需要安装 Node.js、Python、.NET SDK、`artifact-tool` 或源码工具链。

### 1.3 正常工作流程

1. 新建项目，或把 `.txt` / `.md` / `.docx` 剧本拖入监听页；拖入剧本会建立项目并保存原始剧本。
2. 启动或继续任务后，监听页依次显示剧本切分、剧本分析累计、世界观总览、资产设定、Excel 制表和资产生成状态。继续任务由服务端从当前可信阶段规划剩余步骤；例如已经进入 Excel 阶段时只执行正式校验和制表，不会重新切分剧本或生成资产设定。
3. “剧本切分”由确定性编译器建立 Episode/Scene/Block 与稳定证据编号，并在 Block 内无损编译 Clause/Event/Argument；“资产分析”以唯一的 Clause-Scoped Wire V3 让 Agent 并发判断开放语义，再由本地 Resolver 统一仲裁 Assertion，随后完成跨集实体、视觉形态、制作资格、组件级人工确认和正式累计发布。页面阶段及五类累计 JSON 不变，现有世界观、视觉规格、Excel、注册资产和出图队列继续直接消费。完整分工见 [剧本到正式累计资产](docs/SCREENPLAY-TO-CUMULATIVE-ASSETS.md)。
4. 每个项目拥有独立剧本、Cache、输出、队列和锁；切换当前项目或打开 Prompt Studio 不会停止后台任务，项目卡片会继续跟踪阶段切换和实际耗时。
5. 打开“批量出图 / Prompt Studio”，选择制作风格、资产类别、出图限制、后端和各类别参考图。
6. Prompt Studio 根据基础路由、参考图修饰器和 Agent 命中的条件分支生成最终 Prompt 与队列。
7. 使用 Codex 内置 ImageGen 时，软件生成安全交接单，自动创建 Codex 调度任务并提交交接内容；软件内置 ImageGen Skill 会按项目新建或复用 `出图｜<项目ID>` 任务，领取队列、生成图片、落盘并回写状态。剪贴板仅在自动派发失败时用于人工恢复。
8. 使用 Infinite Canvas API 时，登录后从真实项目和模型列表选择目标，直接执行普通资产批量出图或目录批量重绘。
9. Excel 和图片位于当前项目的 `输出` 目录，可从监听页直接打开项目目录或输出目录。
10. 在监听页打开“项目图库”，按类型或 ID/名称查找图片、查看版本与 Prompt；选中不满意的当前版本可提交统一返修意见，新图经人工审核后再设为图库 current。

### 1.4 更新与卸载

- 更新：在监听页的 Codex SDK 授权状态卡点击“检查更新”后，程序才会访问公开的 Gitea Releases。发现新版本后由用户确认下载和安装；安装包会先通过 SHA-256 校验，固定 `AppId` 会识别旧版本，清理旧程序 Payload 后写入新版本，但不删除 `workspace` 或 `.local`。
- 卸载：从 Windows“已安装的应用”卸载。卸载结束时会询问是否同时删除全部项目、Cache、输出、队列和路由预设；默认选择“否”即可保留数据。
- 软件启动时不会联网检查，也不会在后台静默下载更新；不点击“检查更新”就不会发起更新请求。若任务检测到 `CODEX_RUNTIME_INCOMPATIBLE`，界面会提示用户返回该状态卡更新。仍可直接运行版本号更高的安装包覆盖升级。

> 安装包当前未使用商业 Authenticode 代码签名证书。首次在其他电脑运行时可能出现 Windows SmartScreen 提示；发布者应同时提供 `SHA256SUMS.txt` 供接收者核对文件完整性。

## 2. 产品功能

### 2.1 主监听窗口

- 项目卡片：新建、选择、重命名和删除当前项目。
- 项目目录：打开当前项目根或输出目录。
- 任务状态：大标题显示当前阶段，小标题显示当前剧本来源；总进度条位于阶段标题与阶段卡片之间。
- 阶段卡片：运行中显示状态图标和累计计时，跨阶段、暂停、完成及重开窗口后按持久化时间线恢复；完成后显示完成勾并停止动效。单击可执行的卡片只运行该阶段，跳步会提示先完成上一步；外部资产表已覆盖的上游阶段显示为灰色且不可点击。
- 继续与暂停：持久进度只表示可恢复游标，真实运行状态以项目执行租约为准。任务失败或空闲超时并释放租约后可继续但不可暂停；执行状态无法可信读取时两个动作都会安全禁用。
- 资产拆分概览：角色、生物、群演、场景、道具数量。
- 项目图库：打开当前项目独立图库，以瀑布流查看每个资产的 current 图片、历史版本和待审核返修图。
- 剧本入口：拖入或选择 TXT/Markdown/DOCX，创建项目并启动正式流水线。TXT 与 Markdown 支持 UTF-8、UTF-16（含无 BOM 文本）和 GB18030；DOCX 读取正文、表格和文本框。来源文件进入解析器前仍受单文件 200 MiB、最多 1,000 个文件和来源合计 1 GiB 的防护；解码、抽取并规范化后的正文总量硬上限为 5 MiB。覆盖旧剧本必须显式确认。
- 任务隔离：同一窗口可观察多个独立项目；每个项目的后台进程、Cache、队列和锁互不覆盖。
- 窗口响应性：项目列表和快照在业务内容未变化时不重复发布 React 状态；阶段计时由状态栏与流水线叶组件共享单一时钟订阅，避免根工作台每秒重渲染。

### 2.2 批量出图

- 制作风格：二次元、CG、真人。
- 资产类别：角色、生物、群演、场景、道具，可组合勾选。
- 出图限制：Codex 内置 ImageGen 和 Infinite Canvas API 均会在建立队列时应用限制。
- 参考图：每个资产类别保存独立图片集合；支持点击或拖入、多文件上传、删除和大图预览。
- 参考图方式：无参考图、视觉一致性、风格参考和自定义；自定义方式可填写自己的参考图字段。
- 队列状态：展示待处理、进行中、已完成和失败数量。
- 队列新鲜度：建立队列前必须存在当前来源与资产快照对应的 validation receipt；资产记录变化后旧队列不能继续派发。

### 2.3 Infinite Canvas API

- 切换后端后，批量页直接切换为 API 配置，不再弹出额外配置窗口。
- 输入账号密码后读取真实项目和具有 `image_generation` 能力的模型。
- 支持并发数量、画面比例和 1K/2K 尺寸；不提供 512 和 4K。
- 普通资产批量出图会发送由 Prompt Studio 解析后的最终 Prompt。
- 目录批量重绘支持源目录、输出目录和统一重绘说明。
- 服务地址、密码与 JWT 不写入磁盘；任务子进程只接收允许的环境变量。
- 每次启动返回独立 job ID；界面轮询 supervisor 的真实状态，服务重启、任务被替代或连续通信失败会明确结束旧观察状态，不把按钮永久锁在“运行中”。

### 2.4 Prompt Studio

Prompt Studio 作为覆盖在监听窗口上的同窗口工作台。桌面壳会在屏幕工作区允许时向外扩展窗口，React 前景页叠放在原监听页之上；点击露出的监听页边缘、关闭按钮或按 `Esc` 可返回。打开和关闭会恢复原窗口位置、尺寸与最大化状态。

三个制作工作区：

- 基础提示词：按风格、资产类型和参考图方式查看或编辑通用基础字段；路由轨迹默认折叠。
- 路由/分支：维护条件分支、判断说明、冲突策略和命中后的字段操作。
- 单项检查：粘贴一个资产的完整制作说明，查看解析字段、命中分支和最终 Prompt，并可发起单项出图测试。

本次批量配置位于主监听页的等待批次区域，不是 Prompt Studio 的第四个工作区。Prompt Studio 可以在尚未选择 Excel、尚未建立出图队列时独立打开并保存 Prompt 预设。

路由/分支使用方式：

1. 先选择资产类型、适用风格和参考图方式。
2. 填写通俗的分支名称与“什么情况下使用”说明。
3. 设置命中后要追加、覆盖或替换的目标字段和内容。
4. 在单项测试区提交完整制作说明。Agent 只能从已注册、作用域匹配的分支中判断，不会凭空创建路由。
5. 确认后写入正式 Prompt Catalog；保存和删除都校验 Catalog 指纹，避免多人操作时静默覆盖。

预设与协作：

- 预设卡片可直接点击切换，并支持新建、重命名、删除、导入和导出当前预设。
- 分支支持多选导出，也支持一次导入多个分支文件。
- 同名预设、相同稳定 ID 或疑似同一分支的不同版本会先显示新增、相同和冲突；ID 与名称分别命中不同预设时会拒绝歧义导入，只有确认后才覆盖唯一目标。
- 预设保存在桌面 sidecar 的版本化 JSON 中；保存失败会显示错误，加载或导入期间发生的新编辑不会被旧异步结果静默覆盖。导出包携带 Catalog/compiler 版本与指纹，便于跨版本识别来源。
- 正式分支草稿绑定基础 revision/fingerprint；Catalog 外部变化后必须刷新、合并或明确处理 stale 草稿，保存成功后使用服务端回执替换本地版本。
- 本机预设卡片与正式 Catalog 分支是两个层级；删除预设卡片不会偷偷删除共享正式分支。

### 2.5 项目图库与返修

- 图库跟随监听页当前项目切换，数据、不可变图片、版本索引、返修批次和锁按项目隔离。正式输出 PNG 只是交付副本；图库先按 SHA-256 保存自有内容寻址副本，因此普通重生成、移动或删除交付文件不会让旧版本和返修沿革消失。
- 主视图以瀑布流显示每个资产的一张 current 卡片；类型筛选和 ID/名称搜索在服务端分页执行，卡片使用按图片 SHA 派生并校验的缩略图缓存，不会为整页下载原始 PNG。
- 点击卡片可查看大图并分页加载历史版本。完整 Prompt 和返修意见只在打开具体图片版本后按 `imageId` 加载，支持一键复制；列表、索引和批量端点不会保存或返回整批完整 Prompt。
- Codex 内置 ImageGen、Infinite Canvas API 普通出图和 canonical 目录中的历史 PNG 都会收录；新出图保存精确 Prompt，旧图按可恢复程度标为“重建”或“不可用”。
- 支持单选或多选返修。首版对所选图片使用一条统一意见，每张图片分别作为自己任务的唯一参考图；原图始终保留，新 child 版本先进入待审核状态。
- 角色主图可通过固定 `character-turnaround` 衍生预设生成正面、严格侧面和背面三视图；三视图使用独立 `turnaround` 用途分组，可继续返修，但不能误设为角色主图。
- 返修批次持久化为 `queued → waiting_idle → dispatched → active → review/failed` 状态机；普通流水线或前序批次占锁时会等待，应用重启后仍可恢复，派发失败可在批次面板中重新派发。为避免重复 ImageGen，运行中任务只允许人工确认后恢复，不按静默时长自动重派。
- 图库关闭且没有非终态返修批次时停止定时刷新；项目切换、打开图库、已知非终态批次或上次读取失败时仍按可见性策略刷新，避免空闲轮询，也不会漏掉恢复中的任务。
- 用户在大图中显式“设为当前版本”后才更新图库逻辑 current。此操作不会替换 `输出/资产图/<类别>/<资产ID>_<名称>.png`，因此不改变既有 canonical 输出契约。

数据位置、HTTP 契约和桌面 native 交接安全边界见 [`docs/GALLERY-REVISION.md`](docs/GALLERY-REVISION.md)。

## 3. 运行时架构

```mermaid
flowchart LR
  WPF[".NET 10 自包含 WPF + WebView2"] -->|内置 Node + 随机本地端口 + 会话令牌| API["Node sidecar"]
  UI["React / Tailwind / Radix UI"] -->|固定 DTO| API
  API --> WS["项目工作区"]
  API --> ENG["正式流水线 engine"]
  API --> CAT["Prompt Catalog"]
  API --> AGENT["Codex SDK + 内置 Codex CLI"]
  ENG --> PY["内置 Python + python-docx / Pillow"]
  ENG --> ART["内置 Node + artifact-tool"]
  ART --> XLSX["资产 Excel"]
  CAT --> QUEUE["最终出图队列"]
  QUEUE --> CODEX["Codex App + ImageGen Skill"]
  QUEUE --> CANVAS["Infinite Canvas API"]
  CODEX --> OUT["图片落盘与状态回写"]
  CANVAS --> OUT
```

### 3.1 进程边界

- WPF 使用自包含 .NET 10，只管理原生窗口、WebView2、sidecar 生命周期、安全令牌、保存对话框、系统目录动作和 Codex App 拉起。
- 正式发行版只使用 `runtime/node/node.exe`、`runtime/python/python.exe` 和 `runtime/node/node_modules`。桌面壳先校验 `runtime/runtime-manifest.json` 的布局，再把三个绝对路径通过 `KA_NODE_RUNTIME`、`KA_PYTHON_RUNTIME` 和 `KA_NODE_MODULES` 交给 sidecar；发行版不会静默回退到 PATH 或 Codex 缓存中的运行时。
- Node sidecar 的生产依赖由独立 lockfile 固定。Codex SDK 从该 sidecar 内解析随包提供的 Codex CLI 与 Windows x64 可执行文件，不执行 PATH 中名称相同的裸 `codex`。
- 每个流水线任务先取得项目执行租约。Agent Worker 入口会把环境中的执行编号与规范化项目根下的活动租约、owner、动作和阶段逐项核对，全部通过后才恢复统一的异步执行上下文。该执行链中的所有嵌套 Node/Python 子进程使用同一个环境构造器：先删除环境中大小写不同或过期的执行编号，再只注入已验证上下文；分支分类模块不会自行从环境变量兜底恢复编号。
- Python 负责剧本文档与图片处理；Node 流水线通过 `@oai/artifact-tool` 生成 Excel。两条执行路径都使用桌面壳传入的固定运行时，不要求用户安装开发工具链。
- React 不直接访问文件系统、不执行 PowerShell，也不知道项目绝对路径。
- 桌面模式的 Node sidecar 只监听 `127.0.0.1` 的随机端口。WebView 与 native 使用不同随机令牌；敏感桌面端点只接受 native 令牌。
- 非桌面的 `npm start` / `npm run preview` 也不是裸露的 loopback API：服务端严格核对实际监听端口对应的 `Host`，所有 `/api/` 请求还必须带匹配的 `Origin`（无 `Origin` 时核对 `Referer`）和启动时生成的随机 capability。生产静态首页把 capability 注入当前文档的 meta，最早加载的 bootstrap 只把它加入同源 `/api/` 请求；不使用跨端口共享的 Cookie，并设置 `Referrer-Policy: same-origin`，不会把来源带给其他站点。`npm run dev` 则由 Vite 代理在服务端注入同一 capability。桌面模式继续使用原有 WebView/native token 与 IPC 白名单，不经过这套浏览器 bootstrap。
- WPF 退出时先请求受保护的 `/shutdown`，再通过 Windows Job Object 回收整个 sidecar 进程树。
- 外部导航、新窗口、下载、网页权限、密码自动保存和生产环境 DevTools 均关闭。

### 3.2 项目隔离

开发网页模式默认写入 `.local/workspace`；桌面源码运行和安装版写入软件根的 `workspace`：

```text
workspace/
├─ shared-assets/                    # 当前正式 Prompt Catalog 与公共资产快照
├─ .shared-assets-source.json        # 公共资产来源指纹
└─ projects/
   └─ <projectId>/
      ├─ .ka/                         # 软件内部项目信封；不作为用户交付物
      │  ├─ layout.json               # .ka 布局版本与 owner
      │  ├─ project.json              # 项目身份与显示名称
      │  └─ state/
      │     ├─ gallery/、image-revisions/
      │     └─ metrics/、prompt-studio/
      ├─ 剧本/
      ├─ cache/
      │  ├─ .layout.json
      │  ├─ screenplay/
      │  │  ├─ 元数据/{screenplay-manifest.json,阅读进度.json}
      │  │  ├─ 单集原文/             # 不随分析改写的切分快照
      │  │  ├─ 单集正式结果/         # 本集最终使用的正式资产完整副本
      │  │  ├─ 正式资产.json          # 下游路由、建队、图库统计与 Excel 共用的当前正式资产
      │  │  ├─ 累计记录/             # 内部分析证据与可恢复过程记录
      │  │  ├─ 身份消解/             # 候选、召回、案件、回执和证据账本
      │  │  ├─ 待确认/、统计/、世界观/、视觉规格/
      │  │  ├─ 出图/、交付/
      │  │  └─ .runtime/             # 锁、事务与暂存
      │  └─ 内置参考图/              # 图片与同目录索引
      ├─ 输出/                        # 世界观、资产 Excel、生成图片
      └─ assets/                      # 当前项目使用的 Prompt/模板快照
```

流水线脚本只有一份，固定来自软件目录 `engine/scripts/`；项目目录不再生成或保留 `scripts/` 副本。项目只保存自己的剧本、Cache、状态、资产快照和输出，因此升级脚本无需逐项目同步，也不会出现不同项目执行不同版本代码。`.ka/` 统一收纳项目身份与软件运行账本，图库成品仍在 `输出/资产图/`。旧项目根部的 `project.json` 与 `state/` 会通过独立 journal 和暂存目录搬入 `.ka/`；新旧副本并存时拒绝猜测覆盖。旧项目遗留的脚本副本会在项目空闲且存储迁移完成后安全移除；若存在活动锁或待恢复事务，则延后清理。

项目 ID 由规范化名称和 SHA-256 短指纹生成；名称、文件名、大小、路径边界、符号链接和目录联接都会校验。Windows 路径授权以规范化真实根和稳定 root identity 为准；候选尚未创建时解析最近存在的祖先，项目根消失或恢复链经过目录联接/符号链接时 fail-closed。同一项目的剧本最终替换、pending 决策、流水线动作和 API 批次经过统一空闲/变更协调，不能在提交旧分析时并发换源。项目创建/删除、剧本覆盖、分类回滚、多文件记录、工作簿交付和 JSON 状态各自使用原子替换或带 journal 的恢复协议；恢复证据不足时明确 fail-closed，不把半完成目录伪装为正常项目。

外部资产 Excel 只在导入时解析一次。导入器同时支持季级 `...-S07` 制作表和软件内部导出的资产表，并把两种格式统一覆盖为当前 `正式资产.json`。只有当前图库和回收站都为空时才能导入或重新导入；已清空图片后，历史出图进度、失败记录和回收站清空墓碑不会永久阻止覆盖。内部剧本项目不能切换成外部表来源。导入事务只更新当前正式资产和精简来源元数据，不改写 Prompt 预设或既有队列文件；真正建队和派发时以当前正式资产指纹判断旧队列是否仍有效。之后“根据资产表建立批量队列”、Prompt 路由、图库统计和 Excel 交付都读取当前正式资产 JSON，不会重新选择或解析外部 Excel。journal 依次进入 `prepared`、`committing`、`committed`；只有目标指纹全部符合预期才确认提交。Node 与 Python 共用 `.pipeline.transaction.lock` 串行提交和恢复，避免清理旧事务时碰到下一笔事务。

### 3.3 剧本到图片的正式流程

```mermaid
flowchart TD
  A["导入 TXT / Markdown / DOCX"] --> B["来源指纹与剧本切分"]
  B --> C["最多十二个 Agent 并发提取逐集候选"]
  C --> D["候选就绪即交给独立会话逐块归并"]
  D --> P{"归并结果存在不确定项？"}
  P -->|"是"| Q["人工审核：独立 / 合并 / 新形态 / 排除"]
  Q --> R["固定脚本应用决定并整理资产 ID"]
  P -->|"否"| W["世界观总览"]
  R --> W
  W --> E["按当前正式队列逐资产生成制作说明"]
  E --> J["发布当前 正式资产.json"]
  J --> V["校验并生成最终 Excel；上游到此结束"]
  J --> F["Prompt Studio 基础字段 + 条件路由 + 参考图修饰器"]
  O["导入两类外部 Excel（仅解析一次）"] --> J
  F --> G["Agent 从已注册条件分支中判断"]
  G --> H["生成最终 Prompt 与带快照指纹的项目队列"]
  H --> I{"出图后端"}
  I --> J["Codex App / image_gen"]
  I --> K["Infinite Canvas API"]
  J --> L["图片落盘、进度回写、断点续跑"]
  K --> L
  L --> M["不可变图库回执与版本可见"]
  M --> N["角色三视图衍生与返修"]
```

关键原则：

- Agent 负责只读分析、世界观/视觉建议和候选分支判断；这些回合没有项目写权限、网络或 MCP，正式文件写入由固定 bridge/脚本完成。程序负责作用域筛选、schema 校验、指纹、冲突、字段应用、事务恢复和队列一致性。
- 开始、继续和暂停权限由服务端快照统一发布，客户端不根据阶段文案猜测命令。任务取得租约后还会重新校验当前状态和允许动作，陈旧页面不能绕过待确认检查或把 Excel 续跑退化为整条流水线重跑。
- 条件分支只修改声明的目标字段。普通场景与角色、生物、群演、道具使用同一套字段机制，不再存在 CG 场景专属的 11 项 `sceneDetail` 特例。
- 队列项只有领取后才加锁；成功、失败、暂停和重跑都有显式状态，不把失败伪装成成功。
- 正式校验生成的 receipt 约束内部 Excel 交付；Excel 是上游交付终点。图片队列属于后续出图流程，以当前 `正式资产.json` 的内容指纹作为资产资格依据，不在建队或运行时重新读取 Excel。零资产会产生明确的空交付回执，不把“什么都没做”伪装成普通成功。
- 参考图先校验格式、像素和大小，再按内容指纹保存；同一张图不会因文件名不同被重复存储。
- 视觉规格按资产写入可恢复 staging，最后在来源和事实指纹仍一致时一次合并，避免每个资产重复重写全库。

## 4. 源码目录

```text
CodeX-Asset-Batch-Tool/
├─ desktop/                     # .NET 10 WPF + WebView2 薄壳
│  └─ PromptStudio.Desktop/
├─ engine/                      # 正式流水线，运行时不依赖外部安装包
│  ├─ assets/                   # Excel 模板、Prompt Catalog、基础路由与修饰器
│  └─ scripts/
│     ├─ commands/              # 固定命令入口
│     ├─ lib/                   # 原子 IO、锁、协议、安全与运行时
│     └─ pipeline/              # 切分、汇总、制表、队列和进度动作
├─ skills/                      # 软件运行时内置的四套公共 Skill
│  ├─ .agents/skills/
│  │  ├─ ka-episode-asset-analysis/ # Clause-Scoped Wire V3 高召回事实观察规则
│  │  ├─ ka-world-overview-synthesis/ # 稳定世界观事实的分页汇总与一次修订
│  │  └─ ka-asset-visual-specs/ # SDK 原生发现并显式调用的单资产视觉规格装填
│  └─ registry.json             # 生产 Skill 的统一入口、revision 与内容指纹
├─ src/
│  ├─ server/                   # 本地 API、项目隔离、编排、Catalog、后端服务
│  └─ ui/
│     ├─ components/ui/         # shadcn 风格的 Radix UI 原语
│     ├─ features/              # workbench、Prompt Studio、待确认资产等业务域
│     ├─ services/              # 前端 DTO 与调用适配器
│     ├─ App.tsx                # 稳定应用入口
│     └─ styles/
├─ packaging/                   # 干净发行目录与 Inno Setup 安装包脚本
│  ├─ sidecar/                  # 锁定的 sidecar 生产依赖清单
│  ├─ build-release.ps1
│  ├─ build-installer.ps1
│  ├─ runtime-contract.json     # 内置 Node/Python/artifact-tool 的发行合同
│  └─ installer.iss
├─ tests/                       # Node、服务、UI 契约、桌面、安全、性能、打包测试
├─ tools/dev.mjs               # 4173 前端 + 4174 后端开发入口
├─ docs/                        # 开发说明与不参与运行的参考文档
├─ package.json
└─ vite.config.ts
```

`node_modules`、`.venv`、`dist`、`artifacts`、`.verify`、桌面 `bin/obj` 是可重建的开发或构建目录，不属于源码。`workspace` 与 `.local` 同样不属于源码，但它们保存项目、Cache、输出和本地状态，不能按构建垃圾删除；只有在明确重置数据并完成备份后才能清理。

## 5. 主要实现模块

### 5.1 前端

- `src/ui/App.tsx`：稳定应用门面，只导出正式工作台。
- `src/ui/features/workbench/workbench-app.tsx`：项目、任务、Codex、耗时等领域 hook 与监听页组件的组合层。
- `src/ui/features/prompt-studio/fields/prompt-field-list.tsx`：以冒号为基准对齐的基础/最终 Prompt 字段列表。
- `src/ui/services/project-control-adapter.mjs`：项目、剧本和任务 DTO。
- `src/ui/services/project-workspace-contracts.mjs`：只组合工作台快照 DTO；流水线 execution/control 语义和共用 DTO 原语分别位于 `project-workspace-pipeline-contracts.mjs`、`project-workspace-contract-primitives.mjs`，避免 UI 反向依赖服务端实现。
- `src/ui/services/batch-control-adapter.mjs`：参考图、批次、API 后端和队列 DTO。
- `src/ui/services/catalog-adapter.mjs`：基础路由、字段解析和 Catalog 调用。
- `src/ui/services/route-module-workbench.mjs`：分支草稿、预设导入导出与冲突模型。
- `src/ui/services/builtin-generation-run-adapter.mjs`：项目级内置出图任务状态与开始、继续、暂停、取消命令 DTO。
- `src/ui/services/task-watch-loop.mjs`、`json-dto-equality.mjs`：任务观察收敛；完整 DTO 未发生语义变化时不触发 UI 回调。
- `src/ui/services/workbench-semantic-publication.mjs`、`stage-timing-model.mjs`、`stage-timing-clock.mjs`：工作台业务状态与新鲜度分离、按项目订阅，以及可恢复阶段计时的单时钟叶级发布。
- `src/ui/services/latest-request-gate.mjs`、`preset-import-state.mjs`：项目/请求代际和基于最新状态的预设导入。

### 5.2 流水线与服务端

- `engine/scripts/pipeline/`：保持可由命令行直接调用的薄入口与批次编排。
- `engine/scripts/lib/api_batch/`：API 传输、文件安全、队列契约、单项状态机、批次锁和并发执行。
- `engine/scripts/lib/pipeline-runtime/execution-context.mjs`：项目执行上下文与唯一的子进程环境构造器；不从未验证的环境变量恢复上下文。
- `engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs`：Node 多文件事务的 journal 状态机、指纹校验、提交、回滚和重启恢复。
- `engine/scripts/lib/pipeline-runtime/transaction-protocol/guard.mjs`：Node/Python 共用事务锁的有界等待、释放与并发串行化。
- `engine/scripts/lib/pipeline-runtime/transaction-protocol/operations.mjs`：把写入、删除和调用方快照统一成固定事务操作，并在提交前执行 expected-before 指纹校验。
- `engine/scripts/lib/pipeline-runtime/transaction-protocol/path-safety.mjs`：事务目标、快照与 Cache 根的路径边界、普通文件和目录联接防护。
- `engine/scripts/lib/pipeline_protocol.py`：锁与可恢复事务的兼容门面；实现分别位于 `pipeline_lock_protocol.py`、`pipeline_transaction_protocol.py` 和独立的 `pipeline_transaction_guard.py`。
- `engine/scripts/lib/pending_asset_decisions.py`：待确认资产草稿、撤销、CAS 与显式 finalize 编排。
- `engine/scripts/lib/asset_visual_spec_staging.py`：逐资产 staging、恢复清理和最终合并。
- `engine/scripts/lib/validation_receipt.mjs`、`workbook/delivery-transaction.mjs`：交付快照和工作簿崩溃恢复。
- `src/server/server.mjs`：HTTP 服务组合入口；路由、服务装配、任务运行时和各协议契约位于相邻领域目录。
- `desktop/PromptStudio.Desktop/`：WPF 生命周期、窗口舞台、WebView 桥接脚本与 RPC 领域使用 partial class 分离。

页面使用 React 19、Vite 8、Tailwind CSS 4、Radix UI、Lucide。生产构建把 React、Radix 和图标拆为稳定 vendor chunks，减少主业务包解析压力；长路由列表分页，每页上限 100，10,000 条筛选/分页有性能门禁。

### 5.3 Node sidecar

- `software-workspace.mjs`：项目创建、重命名、删除、剧本、运行时快照和安全路径。
- `project-root-index.mjs`：允许访问的真实项目根索引；一次扫描批量解析项目，避免列表请求对每个项目重复遍历工作区。
- `project-card-snapshot-service.mjs`：在同一索引快照上批量读取项目卡片，最终统一校验项目根身份。
- `pipeline-task-runner.mjs`、`pipeline-task/continuation.mjs`：任务状态机、服务端续跑决策、阶段后缀规划与执行租约续期。
- `api-batch-supervisor.mjs`：无限画板 API 批次 job、状态和同项目任务互斥。
- `builtin-generation-supervisor.mjs`：持久化内置出图意图，串联分类、建队、派发、出图、暂停和故障恢复。
- `codex-agent-worker.mjs`：Codex SDK Agent 调度，也是跨进程执行编号进入统一上下文的唯一信任边界。
- `prompt-registry-service.mjs`：Catalog schema、版本、指纹、基础路由和条件修饰器。
- `prompt-branch-classification.mjs`：候选分支请求、Agent 回执校验和匹配原子写入。
- `workbench-snapshot.mjs`、`workbench-snapshot/workbook-summary.mjs`：持久进度、活动执行、控制权限和可信工作簿收据的只读投影。
- `reference-image-store.mjs`：参考图校验、归类、内容指纹和快照。
- `builtin-batch-service.mjs`：批次保存、队列构建与后端参数。
- `external-asset-registration-service.mjs`：在导入时解析支持的两类资产工作簿，统一覆盖当前 `正式资产.json`，并用一笔事务登记精简来源元数据和待配置队列状态。
- `project-execution-coordinator.mjs`：在项目执行 claim 前校验租约、项目根与 Cache 边界，并恢复遗留事务。
- `server-services.mjs`：组合 sidecar 服务；首次就绪时扫描隔离项目并执行启动恢复。
- `browser-session-security.mjs`：非桌面源码模式的精确 Host、Origin/Referer 与随机 capability 校验；`browser-bootstrap.mjs` 和 `browser-api-fetch.mjs` 负责把当前文档的 capability 只附加到本页 API 请求。
- `storage/atomic-json-file.mjs`：保持旧目标可读的同目录 JSON 原子替换。
- `codex-imagegen-handoff.mjs`：native-only Codex ImageGen 派发票据、明确暂停协议和安全 claim 回收。
- `intinify-canvas-service.mjs`：Infinite Canvas 登录、项目/模型查询和临时会话。
- `desktop-entry.mjs`：桌面固定动作和 native 能力。
- `server.mjs`：loopback HTTP 路由、令牌校验、DTO 边界和静态页面服务。

### 5.4 桌面壳

- `DesktopPaths.cs`：解析 sidecar、engine、Node、Python、`artifact-tool` 和软件数据根，并验证发行 runtime manifest。
- `DesktopSidecar.cs`：启动随机端口 sidecar、校验 ready/health、退出回收。
- `DesktopRpcBridge.cs`：白名单 JSON-RPC；不接受任意命令和任意路径。
- `BuiltinGenerationCoordinator.cs`：独立于 WebView 生命周期发现未终态任务，自动派发 Codex 调度会话并回传真实接管结果。
- `CodexAutomationThread.cs`：在独立后台 MTA 上执行 Codex UI Automation，隔离跨进程 COM 扫描、读取与点击，避免阻塞 WPF UI 上下文。
- `MainWindow.cs`：WebView2 安全配置、窗口舞台、导出保存框和后台协调器生命周期。
- `WindowsJobObject.cs`：保证桌面退出时子进程树不残留。

### 5.5 功能到代码

- 浏览器源码运行安全：`src/server/server.mjs` 负责启用边界，`src/server/browser-session-security.mjs` 负责验证，`tools/dev.mjs` 与 `vite.config.ts` 只在开发代理的服务端传递 capability。
- 外部资产登记：`src/server/external-asset-registration-service.mjs` 负责业务顺序，`engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs` 负责事务状态机，`transaction-protocol/operations.mjs` 负责操作与调用方快照，`transaction-protocol/guard.mjs` 负责跨运行时互斥，`transaction-protocol/path-safety.mjs` 负责路径与快照安全；Python 入口由 `pipeline_transaction_protocol.py` 与 `pipeline_transaction_guard.py` 提供同协议恢复。
- 遗留事务恢复：`src/server/server-services.mjs` 负责启动扫描，`src/server/project-execution-coordinator.mjs` 负责项目 claim 前恢复，登记服务在读取旧队列前再做一次服务级兜底。

## 6. HTTP 与原生桥

主要 HTTP 能力：

- 项目：`GET/POST /api/projects`，项目重命名/删除、剧本上传、目录快照。
- 任务：创建/暂停流水线任务、查询状态和进度；阶段计时单独串行、原子持久化。
- Pending：读取来源/世界观/revision 快照，暂存、撤销并正式应用人工决定。
- Agent 会话：项目隔离的消息、最新 session、提案确认和模型配置。
- Prompt：状态、基础字段、resolve、conditionModule 校验/保存/删除。
- 批次：参考图、内置批次、validation/队列新鲜度和 ImageGen 交接状态。
- Infinite Canvas：登录、项目/模型列表、配置校验、job 启动和状态查询。

桌面 JSON-RPC 白名单：

- `selectProject({ projectId, expectedRevision })`
- `openProjectDirectory({ projectId, kind })`
- `loadApiCatalog(...)`、`selectApiDirectory(...)`、`startApiBatch(...)`、`getApiBatchStatus(...)`
- `openApiBatchSettings(...)` 仅保留旧客户端配置校验兼容，不启动任务
- `prepareGalleryImageRevision({ projectId, batchId })`
- `authorizeCodex()` 打开 Codex App；内置 Agent CLI 登录另走受控 HTTP 接口
- `checkForUpdate()`、`downloadUpdate()`、`installUpdate()`
- `setStudioDrawerOpen({ open, width? })`
- `saveJsonFile({ suggestedName, jsonText })` 受控原子导出

所有接口只返回 UI 必需字段。项目绝对路径、完整交接 Prompt、native token 和凭据不会通过普通网页响应暴露。

## 7. 开发与调试

### 7.1 工具链

- Node.js 与 npm；Vite 8 的开发/构建环境要求 Node.js `^20.19.0` 或 `>=22.12.0`
- Python 3.12；项目使用根目录 `.venv`，正式运行依赖与离线 Splink 原型依赖分别锁定，测试环境安装两者，桌面发行包只包含正式运行依赖
- .NET 10 SDK
- Windows 10/11 x64 与 PowerShell
- Inno Setup 6（只在制作安装包时需要）
- Codex 账号与网络（真实 Agent 验收）；Codex App（只在真实内置 ImageGen 交接验收时需要）
- Infinite Canvas 服务账号与网络（只在真实 API 验收时需要）

安装依赖：

```powershell
cd <源码目录>
npm ci
npm run setup:python
dotnet restore .\desktop\PromptStudio.Desktop\PromptStudio.Desktop.csproj
```

网页开发：

```powershell
npm run dev
```

打开 `http://127.0.0.1:4173/`。Vite 把 `/api`、`/desktop`、`/health` 和 `/shutdown` 代理到 4174；不要用 `file://` 打开页面。

源码桌面调试（只用于快速开发，不代表安装包环境）：

```powershell
dotnet run --project .\desktop\PromptStudio.Desktop\PromptStudio.Desktop.csproj
```

只有定位桌面 WebView 问题时才临时设置 `KA_PROMPT_STUDIO_DEVTOOLS=1`。其余诊断覆盖变量见 `desktop/README.md`。

安装包等价调试（发布验收必须使用）：

```powershell
npm run debug:packaged
```

该入口不产生第二份 Debug 发行物，而是逐文件校验 `artifacts/release/KA-Asset-Batch/release-manifest.json`，并要求当前 Git 工作区干净、当前提交与 Payload 记录的源码提交完全一致，然后直接启动安装程序所消费的同一份桌面 EXE、前端、Sidecar、Node、Python、Codex SDK 和运行时模块。它只额外开启 DevTools，并将项目与 WebView 数据隔离到 `artifacts/debug-data/packaged`，不会读取或修改真实安装目录中的 `workspace`。源码有未提交改动、提交号不一致、Payload 缺失、多出文件或指纹不一致时都会拒绝启动；不能再用上面的 `dotnet run` 结果替代安装包验收。

需要严格执行“先验收、后封装”时，先构筑正式 Payload，运行上述等价调试入口完成验收，再执行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\packaging\build-installer.ps1 -UseExistingRelease
```

`-UseExistingRelease` 不会再次编译源码；它仍会要求工作区干净、当前提交与 Payload 清单一致，并逐文件复核大小和 SHA-256，然后把刚刚验收的同一份 Payload 交给 Inno Setup。

### 7.2 完整验证

```powershell
npm run check
```

真实 Codex Agent 闭环验收前，检查源码依赖中锁定的 Codex CLI 与本机授权状态：

```powershell
npm run check:codex-runtime
```

该命令只解析当前项目依赖中锁定的 `@openai/codex` 及其平台包，不会执行 PATH 中的裸 `codex`，也不会把 `WindowsApps` 内的桌面应用私有程序误判为公共 CLI。它只检查版本与登录状态，不创建 Agent 任务，也不消耗 ImageGen 额度。

`npm run check` 依次执行：

1. 自动发现并语法检查 `src/`、`engine/scripts/`、`tools/` 下的 Node 模块，同时验证服务端组合入口可导入；
2. 检查 `python-docx`、Pillow 是否可导入，并编译检查正式 Python 流水线；
3. 解析检查 engine 与 packaging 中的 PowerShell 脚本；
4. 执行 TypeScript 项目检查；
5. 执行 Vite 生产构建；
6. 执行全部 Node 测试和 Python `unittest`；
7. 执行 .NET 桌面项目构建。

测试覆盖项目隔离、Windows 真实路径与目录联接防护、生命周期恢复、原子写入、可恢复事务、Prompt Catalog、预设导入导出、路由判断、参考图、队列与工作簿交付、Codex 交接、Infinite Canvas 契约、桌面令牌、安全导航、窗口往返、后台刷新语义去重、单时钟订阅、项目索引批处理、布局结构、10k 列表性能和发行契约。Windows 未开放开发者符号链接权限时，相关符号链接攻击测试会明确跳过；其他失败不能忽略。

`npm run check` 不会执行 `npm run check:codex-runtime`，也不会调用真实 ImageGen 或 Infinite Canvas API；这些外部闭环需要在具备账号和网络的验收环境单独进行。它也只检查打包脚本语法和契约，不会自动生成发行目录或安装程序。

真实闭环验收必须另外保留剧本来源指纹、正式工作簿、工作簿注册队列、任务 claim、worker receipt、实际提示词证据、图库回执和最终图片哈希。最近一次单资产盲测已串通“剧本 → 工作簿 → 正式队列 → 主图 → `character-turnaround` 三视图 → 返修 → 图库”，完整范围与未执行的全量生产部分见 [`docs/MODULARIZATION-AUDIT.md`](docs/MODULARIZATION-AUDIT.md)。

### 7.3 构建发行目录

发行构建必须明确提供三份输入，不能依赖 PATH 或某个开发者的 Codex 缓存：

- `NodeRuntimeRoot`：完整 Node.js 运行时根，`node.exe` 位于根目录或 `bin` 子目录，运行时合同要求 Node.js 18+；
- `PythonRuntimeRoot`：包含根级 `python.exe` 的完整 Python 3.12+ 运行时，并精确安装 `packaging/runtime-contract.json` 列出的全部正式 Python 包；离线 Splink 原型不进入桌面运行时；
- `NodeModulesRoot`：生产 `node_modules` 根，必须包含可解析的 `@oai/artifact-tool` 及其依赖。

可以直接传参：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\packaging\build-release.ps1 `
  -NodeRuntimeRoot 'C:\runtimes\node' `
  -PythonRuntimeRoot 'C:\runtimes\python' `
  -NodeModulesRoot 'C:\runtimes\node_modules'
```

也可以先设置与 `packaging/runtime-contract.json` 一致的环境变量，再执行 npm 命令：

```powershell
$env:KA_RELEASE_NODE_RUNTIME_ROOT = 'C:\runtimes\node'
$env:KA_RELEASE_PYTHON_RUNTIME_ROOT = 'C:\runtimes\python'
$env:KA_RELEASE_NODE_MODULES_ROOT = 'C:\runtimes\node_modules'
npm run build:release
```

已有完整 npm 与 NuGet 本地缓存时，可以给脚本增加 `-Offline`：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\packaging\build-release.ps1 `
  -NodeRuntimeRoot 'C:\runtimes\node' `
  -PythonRuntimeRoot 'C:\runtimes\python' `
  -NodeModulesRoot 'C:\runtimes\node_modules' `
  -Offline
```

`-Offline` 会使用 npm 离线缓存，并关闭 NuGet 审计、忽略不可达源；缺少所需 npm 包或 NuGet 包时仍会失败，不会临时从 PATH 或外部 Codex 目录补运行时。

默认输出为 `artifacts/release/KA-Asset-Batch/`，也可通过 `-OutputRoot` 指定 `artifacts` 下的其他目录。脚本会先校验 README、根 `package.json`、`packaging/sidecar/package.json` 与桌面项目 `<Version>` 的版本一致，并在创建 staging 前验证 Node、Python、全部正式 Python 包和 `artifact-tool`；正式构建默认拒绝未提交源码。随后自包含发布 .NET 10 WPF、按 sidecar lockfile 安装生产依赖、写入运行时合同和包含 Git revision／dirty 状态的 `release-manifest.json`。所有烟测通过后才原子替换正式 release，失败构建不会删除上一份可用输出。发行目录禁止包含 `workspace`、`.local`、测试、离线 Splink 原型和开发 CLI。

发行目录中的主要运行文件为：

- `KA.PromptStudio.exe`：自包含桌面入口；
- `sidecar/`：服务端、生产页面、engine、Skills、Codex SDK 与 Codex CLI；
- `runtime/node/`：固定 Node.js 和 `@oai/artifact-tool` 模块根；
- `runtime/python/`：固定 Python 及文档/图片依赖；
- `runtime/runtime-contract.json`、`runtime/runtime-manifest.json`：运行时合同与本次构建解析结果；
- `update-config.json`：公开 Gitea Release 更新源，固定指向 `https://git.dopamine.video/vault/koduku5`；客户端只在用户手动检查时使用该配置，不会在启动时联网，也不会携带仓库令牌；
- `release-manifest.json`：发行目录逐文件清单和哈希。

### 7.4 构建安装包

先按上一节设置三个 `KA_RELEASE_*` 环境变量，然后执行：

```powershell
npm run build:installer
```

也可以直接向脚本传递三个运行时根：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\packaging\build-installer.ps1 `
  -NodeRuntimeRoot 'C:\runtimes\node' `
  -PythonRuntimeRoot 'C:\runtimes\python' `
  -NodeModulesRoot 'C:\runtimes\node_modules'
```

输出：

- `artifacts/installer/KA-Asset-Batch-Setup-2.0.0.exe`
- `artifacts/installer/SHA256SUMS.txt`
- `artifacts/installer/update-manifest.json`

脚本先校验 README、根 `package.json`、`packaging/sidecar/package.json` 与桌面项目 `<Version>` 四处版本一致并运行完整检查，再从一个干净 Git 提交构建发行目录；构筑结束时会再次确认源码仍是同一提交且没有任何未提交文件，随后逐文件复核 Payload 清单，安装程序只能消费这份已核验的 Payload。若 `artifacts/prerequisites/MicrosoftEdgeWebview2Setup.exe` 不存在，会下载并验证微软签名的 WebView2 官方引导程序，最后调用 Inno Setup 6。`SHA256SUMS.txt` 保持标准的 `<64 位十六进制哈希><两个空格><安装包文件名>` 格式，`update-manifest.json` 提供同一安装包的结构化版本、大小和哈希信息。`-SkipChecks` 只跳过前置测试，不能绕过源码/Payload 一致性；安装包构筑明确拒绝 `-AllowDirty`。已有完整 npm、NuGet 和 WebView2 缓存时可向脚本传入 `-Offline`。不要从 `bin/Release`、`bin/Debug` 或源码目录手工打包。

自动更新交接可使用 `/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /KAUPDATE=1 /RESTARTAPP=1` 启动安装包。只有静默模式同时带有 `KAUPDATE=1` 和 `RESTARTAPP=1` 时，安装完成才会重新启动应用；普通安装与手工覆盖安装的启动行为不变。

## 8. 二次开发指南

### 8.1 增加界面功能

1. 新业务视图放入 `src/ui/features/<feature>/`；通用原语放 `src/ui/components/ui/`。
2. 保持 UI 只使用 DTO；本地文件和命令必须通过 adapter → sidecar/native bridge。
3. 复用现有主题 token、卡片间距、抽屉舞台和 motion token。不要在功能修改中顺便重排现有布局。
4. 所有按钮、输入框、选择器和弹窗要有键盘焦点与可访问名称；深色模式下仍需检查勾选、边框和禁用态对比度。
5. 长列表必须分页或虚拟化，禁止一次挂载全部路由/资产卡片。

### 8.2 增加本地 API

1. 在 `src/server/` 实现纯服务模块并写单元测试。
2. 在 `src/server/routes/` 的对应 route 模块注册固定路径、方法、body 上限和 DTO 校验，由 `server.mjs` 统一组合。
3. 前端在 `src/ui/services/` 添加 adapter，组件不直接拼 URL。
4. 若涉及目录或系统动作，进入 native RPC 白名单；不要接受网页传入任意绝对路径、程序名或命令行。
5. 加入 `check:server` 与对应集成测试。

### 8.3 增加流水线动作

1. 协议和通用 IO 放 `engine/scripts/lib/`，具体动作放 `engine/scripts/pipeline/`，固定入口放 `engine/scripts/commands/`。
2. 由 `pipeline-task-runner.mjs` 注册明确动作；不允许前端传入任意脚本。
3. 每项动作必须支持项目根边界、锁、幂等/恢复、原子写入和清晰失败状态。
4. 流水线编排属于宿主代码，更新对应的 `src/server/`、`engine/asset_evidence_compiler/` 与 `engine/scripts/` 契约；模型语义只更新 `skills/.agents/skills/` 下对应的原生 Skill。剧本事实观察使用 `ka-episode-asset-analysis`，实体、形态和制作规则由版本化新引擎合同管理，世界观总览使用 `ka-world-overview-synthesis`，正式资产视觉规格装填使用 `ka-asset-visual-specs`。不要在 `skills/` 根或每个项目中另建 Skill 副本。

### 8.4 增加提示词路由/分支

1. 基础路由放 `engine/assets/图片生成/prompts/routes/`。
2. 通用字段片段放 `fragments/`，参考图规则放 `modifiers/reference-mode.json`，条件分支放正式 conditionModules。
3. 为分支设置稳定 ID、通俗名称、作用域、自然语言判断说明、选择策略和字段操作。
4. 先走 validate，再携带当前 Catalog 指纹保存。不要绕过 schema 版本、迁移、冲突和指纹检查。
5. 用“单项检查”验证候选范围、Agent 命中和最终字段，再导出分支或预设给其他成员。
6. 不为某种风格/资产私造独立字段体系；确有新字段需求时先更新统一字段契约和所有资产类型测试。

### 8.5 代码质量与模块边界

1. 仓库文本由根 `.gitattributes` 统一为 LF；仅 Windows 批处理文件（`.bat`、`.cmd`）保留 CRLF，图片、字体、Office 文档和可执行文件按二进制处理。不要依赖个人 `core.autocrlf` 设置修正仓库内容。
2. `npm run check:node-syntax` 会自动发现并检查 `src/`、`engine/scripts/`、`tools/` 下的全部 `.js`、`.mjs`、`.cjs` 模块；新增模块不需要维护手写文件清单。`npm run check:engine-python` 会递归编译检查 `engine/scripts/` 下的 Python 文件。
3. `npm run check` 同时执行自动语法发现、服务组合入口导入、领域合同测试、类型检查、前端构建和桌面构建。保留的领域级 `check:*` 是兼容入口并复用自动发现；真实入口与跨模块协议由 import smoke 和测试套件验证。
4. 生产模块继续遵守 550 行硬上限；接近上限的 coordinator、service、hook 或 runner 必须先按状态机、协议、持久化、分页/查询或执行阶段拆分，再增加功能。不得通过提高门禁上限或把多种职责搬进另一个大文件来绕过检查。
5. 拆分出的内部模块保持单向依赖：入口负责组合，领域服务负责业务规则，存储/协议模块负责 IO 与校验；UI 组件只能经 hook/adapter 调用本地服务。公共导出、CLI 参数、HTTP DTO 和落盘协议的兼容性必须由回归测试固定。
6. 当前图库、视觉规格和 API 图片批次已按上述规则拆为状态机/只读操作/DTO、分页与详情 hook、进度 runtime、单项 transition 和 batch workflow。后续功能应扩展对应子模块，不要把职责重新堆回总 service、hook 或脚本入口。

### 8.6 版本发布

1. 同步更新根 `package.json`、`packaging/sidecar/package.json` 和 `desktop/PromptStudio.Desktop/PromptStudio.Desktop.csproj` 中的 `<Version>`。
2. 更新两个 lockfile。
3. 更新 README 的当前版本与变更说明。
4. 执行 `npm run check`。
5. 准备并固定 Node、Python、`artifact-tool` 三个发行输入，执行 `npm run build:installer`。
6. 在干净 Windows 用户环境执行安装、启动、覆盖安装、卸载和数据保留测试。
7. 把安装程序、`SHA256SUMS.txt` 和 `update-manifest.json` 作为同一个公开 Gitea Release 的资源发布。有代码签名证书时，对 EXE 和安装程序签名并重新生成校验资源后再发布。

### 8.7 发布在线更新

客户端只接受格式严格一致的稳定 Release：

- Release 标签必须是 `vX.Y.Z`，例如 `v1.1.2`；不能使用草稿或 Pre-release，且新版本应作为最新稳定 Release 发布。
- 安装包必须精确命名为 `KA-Asset-Batch-Setup-X.Y.Z.exe`，版本须与标签一致。
- 同一个 Release 必须包含精确命名的 `SHA256SUMS.txt` 和 `update-manifest.json`；构建脚本已经生成所需格式。
- 发布前应同时更新根 `package.json`、`packaging/sidecar/package.json` 和桌面项目中的 `<Version>`；任意一处版本不一致时构建会直接失败。根项目与发布 Sidecar 锁定的 `@openai/codex-sdk` 版本也必须一致。
- 更新源由 `packaging/update-config.json` 指定，固定使用 Gitea 仓库 `https://git.dopamine.video/vault/koduku5`。该仓库及其 Releases 必须允许匿名读取；客户端不会内置 Gitea 令牌。

发布后，旧版本用户可在监听页的 Codex SDK 授权状态卡点击“检查更新”。若内置 Codex 版本冲突已经阻断任务，失败提示会明确指向该入口；软件不会仅因启动而请求 Gitea。

## 9. 故障排查

- 页面打不开：安装/修复 WebView2 Runtime，检查安全软件是否阻止本机随机端口或程序目录中的 `runtime/node/node.exe`。安装版不应改用系统 PATH 中的 Node。
- 提示“发行包运行时合同不完整”：确认程序目录保留了 `runtime/runtime-manifest.json`、`runtime/node/node.exe`、`runtime/python/python.exe` 和 `runtime/node/node_modules/@oai/artifact-tool/package.json`；缺失时重新安装完整安装包，不要从其他电脑零散复制单个文件。
- Codex Agent 未连接：在软件内点击 Codex 登录并完成浏览器授权；源码环境也可运行 `npm run check:codex-runtime` 检查锁定 CLI 与登录状态。安装 Codex App 不能代替内置 CLI 的授权检查。
- Codex ImageGen 任务没有打开：确认 Codex App 已安装并登录；若交接文本已经复制，可在 Codex App 中手动新建任务并粘贴。这个问题与打包的 Node/Python 运行时无关。
- 剧本处理或 Excel 失败：先查看项目 `cache` 中的任务错误；安装版若提示 Python、`python-docx`、Pillow 或 `artifact-tool` 缺失，应重新安装完整发行包。源码调试环境则检查 `requirements.txt` 和 `KA_PROMPT_STUDIO_*` 开发覆盖变量。
- 发行构建提示缺少运行时根：传入 `-NodeRuntimeRoot`、`-PythonRuntimeRoot`、`-NodeModulesRoot`，或设置对应的三个 `KA_RELEASE_*` 环境变量；三者用途不同，不能用同一个目录代替。
- `-Offline` 构建失败：确认 npm 与 NuGet 本地缓存已经包含 lockfile 和桌面项目所需版本；`-Offline` 不负责下载缺失依赖。
- 安装包构建失败：确认 Inno Setup 6 的 `ISCC.exe` 已安装；首次构建还要能够下载微软 WebView2 引导程序，已有文件也必须通过 Microsoft Authenticode 签名校验。
- 输出目录打不开：只能通过桌面版调用；网页开发版没有系统目录权限。
- API 登录后无项目/模型：确认账号有可用项目，模型包含 `image_generation` 能力，并检查服务地址是否可访问。
- API 界面停留在旧“运行中”：读取当前 job 状态；sidecar 重启会返回 idle，新的 job ID 会替代旧观察。连续通信失败后界面会解除旧运行态，可重新检查后启动。
- 路由保存冲突：重新加载最新 Catalog，再对比并合并草稿；不要直接覆盖共享 JSON。
- 校验凭证或队列过期：重新运行正式校验，再重建 Excel/队列；不要继续派发旧队列。
- Agent 会话显示“已中断”：sidecar 已重启或原子快照恢复了旧运行态；这不表示 Agent 仍在后台运行，请新建消息继续。
- 提示 `*_RECOVERY_REQUIRED`：不要删除 `.upload-*`、事务 journal、backup 或 lock 证据；先保留整个项目目录并查看具体恢复错误。程序只会自动清理能够证明安全的孤立临时文件。
- 预设保存失败：先保留导出文件，不要继续以空字段覆盖；检查软件根 `.local/desktop` 是否可写且不是符号链接，再重试。
- 更新后项目不见：确认安装到了原目录，或把旧安装目录保留的 `workspace` 移到新软件根。不要只复制单个 Cache 文件。
- 空项目：未导入剧本时只允许配置和查看；启动正式流水线前必须导入 TXT/DOCX。

## 10. 当前边界

- 仅发布 Windows x64 桌面版。
- 在线更新使用公开 Gitea Releases，且只在用户点击 Codex SDK 授权状态卡中的“检查更新”时联网；没有启动检查或后台静默下载。内置 Codex 版本冲突只弹出定向提示，不会绕过用户确认自动更新。
- Codex 内置 ImageGen 仍以 Codex App 任务为执行权来源；Node SDK 不冒充图像生成能力。
- Infinite Canvas 作业状态只保存在当前 sidecar 内存中；队列和单项进度会落在项目里，但关闭桌面程序后不能承诺恢复原 job ID。
- 本机预设状态有原子文件写入和前端编辑代际保护，但没有跨桌面进程 CAS；桌面单实例限制是默认并发边界。正式共享 Catalog 仍使用 fingerprint CAS。
- 发行安装包未商业签名，跨机器分发可能触发 SmartScreen。
- `App.tsx` 只保留应用入口；工作台与 Prompt Studio 已按 feature 放在 `src/ui/features/`，现有布局和动效契约保持不变。

补充文档：

- `docs/PROJECT-STRUCTURE.md`：目录所有权与新代码放置规则。
- `docs/GALLERY-REVISION.md`：项目图库、版本语义、返修队列、HTTP 与 native 交接边界。
- `docs/MODULARIZATION-AUDIT.md`：模块化完成标准、自动门禁和保留长模块说明。
- `docs/DESKTOP-BRIDGE.md`：桌面令牌和 RPC 安全边界。
- `desktop/README.md`：WPF/WebView2 生命周期与发布布局。
- `skills/.agents/skills/*/references/`：对应 Skill 在运行期必须读取的补充协议。
- `docs/reference/`：资产数据、提示词写法和 Infinite Canvas API 等开发参考，不参与运行。
