# Ticket 04 工作台真实浏览器定向验收

2026-09-08：使用独立 headless Edge、正式 React 工作台组件和真实审核服务完成验收。仅写系统临时项目，不读取用户项目，不操作用户的 in-app 4235 标签页。

## 复现

`serve.mjs` 每次启动创建新的临时样例；自动初始化测试要求全新、尚未建立审核草稿的 4234 服务。只重启隔离服务，不能拿实际项目代替样例。

```powershell
$env:KA_REVIEW_BACKEND_ROOT = 'C:/Users/liuzhuonan/.codex/worktrees/2dd7/CodeX-Asset-Batch-Tool'
$env:KA_REVIEW_PORT = '4234'
node .scratch/ui-interaction/verification04/serve.mjs
```

另一个终端运行：

```powershell
node .scratch/ui-interaction/verification04/check.mjs C:/Users/liuzhuonan/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs
```

Playwright 来自已安装的 Codex workspace runtime，不新增项目依赖。Edge 以 `channel: msedge, headless: true` 独立启动，不连接用户浏览器。

## 已验证

- 初始 GET 为 `canInitialize=true / canEdit=false`。点击工作台入口后浏览器发送一次 `POST /screenplay-pipeline/review`，再次 GET 返回可编辑草稿，关系判断可以点击，没有额外开始按钮。
- 首次打开仅初始化，没有关系 command、生成或锁定请求。关闭再打开保持同一 `sourceRevision`，不重复初始化。
- 真实身份原文可以展开阅读。两张卡分别标明当前对象和对照对象，生产说明、重要性、参考等不混入人工消歧卡。
- 点击“不同实体”实际请求仅含当前对象的 `draftAssetIds: [anchor]`，对照项 identity 保持原值；疑点处理后进入完整队列。撤销恢复原疑点。
- 点击“同一造型，合并”打开专用保留项窗口，仅一个保留项选择器，没有通用关系操作菜单。选择小明并保存，4 项变 3 项，保留项聚合 3 次出场事实；撤销恢复 4 项及原疑点。
- 1291×920、1052×920、600×920 下，文档／对话框及可见按钮、折叠行、表单、文本均无水平越界。600 宽时纵向滚动可到达全部三个判断。
- 没有浏览器 `pageerror`。独立浏览器验证结束时共 1 次初始化、2 次关系 command、2 次撤销；fixture 恢复为 4 项及 1 组疑点。

## 截图与边界

- `review-1291.png`、`review-1052.png`：宽屏与较窄桌面布局。
- `review-600.png`、`review-600-actions.png`：窄屏身份卡及纵向滚动后判断卡。
- `evidence-expanded-1052.png`：真实身份原文展开。
- `merge-choice-1052.png`：专用合并保留项窗口。
- `result.json`：主检查的请求计数、窗口宽度和无运行错误记录。

本次验证初始化、关系修改、撤销和响应式交互，不调用模型生成，不证明提取模型在任意剧本上的准确率。100 条证据的限高／筛选由组件保留，但本 fixture 是短原文样例，本次浏览器证据不冒充百条压力测试。

## 当前处理项删除补充验收

2026-09-08，`check-delete.mjs <playwright/index.mjs>` 使用独立 headless Edge 在 4234 验证：只有正在处理的卡片右上角有“删除此项”，对照侧没有。确认窗完整显示对象名称，说明仅当前队列项、保留对照／证据、可撤销。

测试先注入一次合成 HTTP 409（只用于失败界面验证，不写服务），确认错误后窗口仍打开、资产数未变；再通过真实服务删除黑帽男子，4 项变 3 项，对照小明的 identity／原文／出场事实均未改变；真实撤销恢复黑帽男子全部原文、出场及疑点。请求严格为 `delete + 当前 draftAssetId`。浏览器无运行错误。

截图：`delete-entry-1052.png`、`delete-confirm-1052.png`；结果：`delete-result.json`。未操作用户正在浏览的 4235。

## 2026-09-08 用户反馈修正：统一处置区与精简状态

删除入口已从双方资料卡移到下方统一处置区，与关系判断相邻；按钮明确写出当前处理项名称。资料卡不再接受删除操作属性。去掉重复的“身份待确认／造型待确认”和“身份待核对”，保留具体疑点说明、正在处理与对照对象的区别。

在 4245 独立样例服务复测，真实删除只移除当前条目，对照与证据不变，撤销恢复；注入 409 后确认窗口保留。1052 与 600 宽度下入口可见且不越界，浏览器无运行错误。现有组件回归通过。更新后的 delete-entry-1052.png、delete-entry-600.png、delete-confirm-1052.png 与 delete-result.json 记录本次结果；前文“卡片右上角”的旧布局已被本次反馈替代。

## 2026-09-08 追加：统一四项处置与组号直达

四项处置使用一致尺寸、圆角、图标与两层文字，删除以红色图标区分，仍明确作用对象并保留确认。宽屏四列、较窄双列、手机单列。多组疑点显示可直接点击的全部组号，当前组高亮，不要求逐组翻页。

真实删除与撤销再次通过。导航专用验证将已保存疑点 DTO 复制为八个不同 caseId，仅验证界面切组，不冒充八组真实 Agent 结果：第 1 组直接点击第 8 组，再直接返回第 1 组，600 与 1291 宽度通过。截图 review-navigation-600.png、review-navigation-1291.png；组件回归及 TypeScript 通过。

## 2026-09-08 追加：多组改为对象列表

用户指出数字入口数量增加仍会堆积；组号按钮已替换为左侧名称列表，展示每组双方对象，列表独立滚动、选中项高亮。可直接浏览点击，搜索只是可选过滤。窄屏通过列表抽屉选择，选定后关闭，右侧回到对应资料顶部。完整队列内的关系目标选择属于另一处流程，按用户最新要求采用先勾选两方再修正，不沿用此疑点导航作为目标选择器。

20 组带不同样例名称的 DTO 专门验证列表：直接浏览、筛选第 20 组并切换、返回第 1 组、窄屏选第 8 组，均通过。此导航样例不代表真实提取的 20 组。真实服务删除、409失败保留与撤销继续通过，浏览器无错误；最新截图 review-list-1291.png、review-list-drawer-600.png。前文数字导航已被本次修改替代。

## 2026-09-08 追加：按侧打开全高阅读窗

以 `a218a18` 为正式实现，在 4241 独立样例服务运行 `check-reader.mjs <playwright/index.mjs>`。此脚本通过只读 GET 响应注入每侧 100 段长出场文本，明确是阅读布局压力样例，不代表 Agent 提取结果。

首次点击只打开对应一侧固定阅读窗（1291×920 下高约 920、宽约半窗），对侧保留原卡且几何位置完全不变，入口实际可以点击；再次点击对侧才形成双阅读窗。100 段不会扩大工作台 scrollHeight。两侧正文独立滚动、切换内容、关闭，Escape 只关闭焦点所在阅读窗，工作台仍打开。始终只有工作台一个 dialog，没有新增模态遮罩，所有操作均无写请求。600 宽度下阅读窗全宽且无水平溢出。

截图 `reader-one-side-1291.png`、`reader-100-passages-1291.png`、`reader-mobile-600.png` 和 `reader-result.json` 记录最新验收；早期下拉展开或覆盖双方的全屏模态阅读方案均已被替代。未操作用户可见 4235 或真实项目。
