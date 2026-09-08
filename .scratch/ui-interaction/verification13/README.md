# Ticket 13 验收记录

2026-09-08。产品提交 `871713b`，后续验收修正随本记录提交。

## 实现边界

- 用一个区域展示返修、衍生两行。空队列只占约 82px，不渲染空进度条；双队列活动样本约 140px。批次详情内不再渲染第二套进度条。
- 衍生持久需求和 supervisor 已派发部分共用 batchId，展示按 batchId 去重，以完整需求计算数量，保留未派发的等待参考图项。旧 runtime-only 衍生批次仍可读。
- 两个队列不合并计数或调度。运行阻断、等待容量、恢复落库等状态保留；暂停和取消优先显示持久需求状态。
- 暂停、继续、重试、取消确认以及全部 Prompt 重绘准备失败重试收进同一区域的折叠明细。不再只显示第一批准备失败。
- 展开/关闭详情不启动或取消任务。项目切换清除旧项目错误和操作状态；关闭图库停止该观察轮询，重新打开读取服务器状态。没有新增持久任务状态，未修改后端、调度器、资源池或任务输入。
- 详情中的衍生执行说明取持久需求响应自带 execution，避免同时展示较旧 supervisor 文案；共享容量仍来自执行状态。已有单独需求详情保留参考对象与等待原因。

## 验证

- `npm run typecheck` 和 `npm run build` 通过，保留既有 chunk 大小提示。
- 定向运行 `tests/gallery-derivation-batches.test.mjs`、`tests/gallery-ui-contract.test.mjs` 和新投影测试，共 20 项初次通过；新增阻断状态用例后单独重跑投影 5 项通过。包括真实服务/API 的暂停、恢复、取消、部分失败重试、在途收尾和共享生产 lane 约束。
- 真实 Edge headless 挂载生产 `GalleryBatchProgress` 和 `useGalleryDerivationBatches`，隔离 adapter 返回明确样本。验证同 batchId 不重复计数、同时运行、部分失败、等待参考图、暂停/继续/重试/准备失败重试的精确 projectId/batchId、取消必须确认、空态无进度条、刷新和类别切换不会额外发控制命令、键盘展开详情。
- 1052×890、600×890 和深色模式截图人工检查通过，没有页面异常或横向溢出。截图：[运行](active-1052.png)、[取消](cancelled-1052.png)、[空队列](empty-1052.png)、[窄窗口](narrow-600.png)、[深色详情](details-dark-1052.png)。
- 根代理已将产品提交合入 main，并在用户 4173 的实际图库看到紧凑空态，无重复大卡。

## 复跑

在仓库根运行 `node .scratch/ui-interaction/verification13/serve.mjs`，然后：

```powershell
node .scratch/ui-interaction/verification13/check.mjs C:/path/to/playwright/index.mjs
```

隔离服务使用 4223；Playwright 使用本机 Edge。没有请求生产生成器，没有修改用户项目或真实图片。fixture 的变更记录用于确认控制调用契约；真实持久批次规则由上述服务测试覆盖，完整生产环境联合运行由 15 验收。
