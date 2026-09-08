# Ticket 10 验收：主图应用保存预设

产品提交：`56b0e09`（保存预设执行）、`d395086`／`d09c39d`（API 执行与恢复）、`2863273`（监听配置同步）。本票定向验收已完成。

## 已实现并证明

- 图库只把已选当前有效主图交给预设；抽屉直接列出保存好的预设按钮，点击即批量提交，没有自由要求、画幅临时改写、第二次参考选择、待补图或目标造型选项。
- 读取当前整套预设的持久资料；提交时冻结完整预设内容及各自当前主图的具体版本、文件摘要和最终提示词。所有项在发布批次前冻结，恢复不再查询新的预设或主图。
- 补充图片组使用造型身份和预设稳定 ID，而不是批次或来源图片 ID。重跑进入同一组历史，输入始终是当时主图；另一预设有自己的组。
- 补充图片返修继续携带原预设快照，采用只改变自己的补充组，不改造型主图、正式资产、Excel 或系列造型身份。
- 新单图／批量 API 拒绝自由要求、目标造型、待补图来源。恢复旧批次时保留已冻结任务；尚未冻结的旧 target/free 项失败并显示“请从正式队列生产”，后续轮询不循环重试或登记新造型。

## 服务及运行时验证

以下测试执行真实临时目录、队列冻结、领取、Prompt 证据、工作器回执、图库登记与版本采用，不调用付费图片生成：

- `node --test tests/gallery-saved-preset-execution.test.mjs tests/gallery-ui-contract.test.mjs tests/derivation-preset-management.test.mjs tests/gallery-adapter.test.mjs`：31 项通过。
- `node --test tests/gallery-derivation-batches.test.mjs tests/gallery-single-visual-derivation.test.mjs tests/gallery-independent-products.test.mjs tests/gallery-revision-review.test.mjs`：40 项历史兼容回归通过。
- `tests/gallery-revision-service.test.mjs` 与 `tests/gallery-derived-groups.test.mjs`：服务／分组 37 项通过；同时运行的 UI 断言曾因旧源代码布局断言失败，改为当前请求编号和主图选择后，UI 5 项已通过。
- `npm run typecheck`、`npm run build` 通过，构建仍有原有体积提示。

历史案例使用 `tests/support/gallery-legacy-derivation-fixture.mjs` 明确的 **仅测试历史写入器** 构造过去合法的记录，继续覆盖那些图片的读取、返修、采用及恢复。它不接入生产服务或任何路由。新公开 API 拒绝旧写入由 `gallery-saved-preset-execution.test.mjs` 独立覆盖；历史案例通过不表示仍允许用户创建自由造型。

## 浏览器与请求／结果关联

复现：

```powershell
node .scratch/ui-interaction/verification10/serve.mjs
node .scratch/ui-interaction/verification10/check.mjs <playwright/index.mjs 的绝对路径>
```

隔离端口 4230，独立系统临时项目；没有读取或修改用户项目。页面挂载正式 `GalleryDerivationDrawer` 和 `GalleryAdapter`，通过真实 HTTP 图库 API 提交，后端使用正式服务、队列和图片历史。选择卡及结算按钮只是验收支架。

浏览器已验证：

- 1291、1052、600 宽度无页面横向溢出，预设可点击，没有自由文本输入。
- 两项当前主图应用默认三视图，POST 只有 `items`、`presetId`、`requestId`，两条任务各自绑定自己的来源图片。
- 回执登记后逐条核对 `imageId → imageOwner.galleryStyleId/productId`，主图保持不变；再应用自定义“服装细节”，使用保存的 4:3。
- 共两次实际提交、四条任务；浏览器无异常。
- 截图：`presets-1291.png`、`presets-1052.png`、`presets-600.png`、`results-1052.png`，1052 布局已人工查看。

工作器结算使用已有全尺寸黑衣／白衣样例原图字节，用来验证结果路径与归属。截图里的“三视图”结果是 **测试回执图片，不是声称真的生成了三视图**；该验收不证明视觉生成质量或真实 API 模型执行。API 模型继承与协议执行证据见下节；完整应用联合验收由 Ticket 15 承接。

## API 监听配置与图库执行联合验收

监听使用服务端保存的明确后端、项目及模型配置，图库冻结同一配置快照。初次渲染、项目切换与刷新只读取状态；只有用户明确切换后端或修改设置时才写入。选择 API 但尚未连接真实目录、选定项目和模型时，保存为待配置状态，执行失败会指出需要配置，不会悄悄改用内置后端。密码及登录 token 不写入项目配置，刷新后密码为空。

API 执行器将任务派往实际 HTTP 协议适配器，上传每项冻结主图、提交指定模型、轮询与下载结果，经正式图库回执路径登记。已启动任务不读取之后的新模型配置。断线仅恢复原远端任务；远端明确失败后用户点击重试才创建新 attempt，成功结果不会重复登记。

```powershell
node .scratch/ui-interaction/verification10/serve.mjs
node .scratch/ui-interaction/verification10/check-api.mjs <playwright/index.mjs 的绝对路径>
```

每个浏览器验收应使用新启动的隔离服务。`api-config.html` 挂载正式 `useApiGeneration`、`ApiGenerationWorkspace` 与 `GalleryDerivationDrawer`。远端是本地 HTTP 合同模拟服务，项目、图库、配置、执行器、图片上传与下载均走实际实现；没有使用供应商账号或付费生成。

2026-09-08 浏览器实测结果：

- 初次进入没有配置 PUT，明确切换 API 后可连接真实本地 HTTP 目录；选模型前配置仍为空。
- 选择项目及 `model-a` 后，勾两张当前主图点已保存预设，冻结两项各自来源版本。
- 监听改为 `model-b`，原任务继续以 `model-a` 发出两次远端生图 POST，每项恰好一张自己的参考图。
- 结果 `imageId → galleryStyleId/productId` 归属正确，两条回执进入原资产补充组。
- 刷新只有 GET，没有以渲染默认值覆盖配置；仍为 `model-b`，密码为空。显式切回内置才持久化 builtin。
- 浏览器错误为零。1052 宽截图 `api-monitor-1052.png` 已查看，正式深色设置控件无横向溢出。

最终运行：

`node --test tests/gallery-api-preset-execution.test.mjs tests/gallery-api-client-recovery.test.mjs tests/gallery-saved-preset-execution.test.mjs tests/derivation-preset-management.test.mjs tests/gallery-ui-contract.test.mjs tests/gallery-revision-service.test.mjs`

45 / 45 通过。`npm run typecheck`、`npm run build` 通过；构建只有原有分块体积提示。API 服务作者另执行的 47 项队列／supervisor／lane-port 定向回归通过，具体测试记录见其提交；不计入这里亲自执行的 45 项。