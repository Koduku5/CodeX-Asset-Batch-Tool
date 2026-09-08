# 完整队列交互隔离验收

使用正式审核、制作内容 HTTP 路由与真实磁盘存储。`serve.mjs` 在临时目录创建四项隔离资产，含身份疑点与历史复用；世界观和说明是明确预写的展示资料，未调用模型。不会读取或修改用户项目。

```powershell
$env:KA_QUEUE_EDIT_PORT = '4241'
node .scratch/ui-interaction/verification-queue-edit/serve.mjs
node .scratch/ui-interaction/verification-queue-edit/check-final.mjs C:/Users/liuzhuonan/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs
```

浏览器入口保持 `/.scratch/ui-interaction/verification04/workbench.html`，因此协调者可在旧预览端口替换服务而保留地址。设 `KA_QUEUE_EDIT_URL` 可让测试连接其他隔离端口。每次完整测试使用新服务创建的全新夹具。

已通过实际 headless Edge：

- 普通点击只看详情；Shift 点击、Shift+Enter、Shift+Space 选择或取消；不显示复选框；最多两项，筛选后保留选择。
- 单选也能修正关系并删除当前项；真实删除后连续撤销恢复删除、合并。
- 双选归入与合并只带所选双方；未确认目标限制与后端一致，换合法方向即可保存。
- 复用与新造型两个归入方向，以及合并保留复用项：真实命令成功，系列 `library.json` 字节未变。
- 名称原位修改：Escape 不关闭工作台；注入 HTTP 409 后输入保留，重试真实保存。类别 409 后保持原值。
- 资料卡沿用身份核对组件；各自制作说明通过真实 PUT 保存。复用名称、类别、制作说明只读。
- 1291、1052、600 宽度无水平溢出，无浏览器 pageerror。截图为本次隔离服务，不代表真实模型输出。

另外使用仍运行的 verification06 正式发布隔离项目实测：锁定后的界面没有关系选择入口、改名或改类控件；Shift 点击仍仅能查看。

定向 `npm run typecheck` 与 `node --test tests/production-review-ui.test.mjs tests/production-content-ui.test.mjs` 通过。新增卡片权限/长文 DOM 契约 `tests/production-queue-card-ui.test.mjs` 通过。

阅读窗现限定在完整队列的右侧工作区，重新运行 `check-reader.mjs`（与上面相同 Playwright 参数）通过。普通点击只查看、Shift 选择保持；首次阅读只打开对应侧，对侧原卡位置不变且阅读入口实际可点击，再点它才打开另一窗。原卡保留挂载及几何位置、覆盖侧 inert 防穿透，不新增 dialog 或模态遮罩。关闭任一窗恢复该侧资料，另一窗不受影响；选择及未保存制作说明保留，阅读过程没有写请求。随后真实 PUT 只保存对应 assetKey，右侧说明不变。

`check-workspace.mjs` 实测 1291、1052、600：搜索与类别在紧凑左栏；世界观在右侧顶部；单项阅读占满右侧资料区域，两项各占一半，均严格不越过 `data-evidence-workspace` 边界。左侧搜索可实际点击，底部关系按钮可实际打开关系窗口，顶栏与世界观不被盖住。普通点击第三项只看第三项，保留之前两项关系选择；当前查看与选择态的 computed 背景及边框颜色确实不同。无水平溢出或浏览器错误。

`workspace-*.png`、`workspace-result.json` 保存完整布局证据；`reader-*.png` 与 `reader-result.json` 保存工作区内阅读、输入保留与精确保存证据。此前完整队列半窗口 fixed 方案已被本次工作区方案替代；待核对页面的独立阅读布局不在本次改动范围。
