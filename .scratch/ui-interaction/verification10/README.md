# Ticket 10 阶段验收：主图应用保存预设

产品 checkpoint：`56b0e09`。本票仍在实施，API 模型继承正在独立适配，尚不标记完成。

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

工作器结算使用已有全尺寸黑衣／白衣样例原图字节，用来验证结果路径与归属。截图里的“三视图”结果是 **测试回执图片，不是声称真的生成了三视图**；该验收不证明视觉生成质量或真实 API 模型执行。模型继承／实际 API 适配须在后续提交中证明，完整应用联合验收由 Ticket 15 承接。
