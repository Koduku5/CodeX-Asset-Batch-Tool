# Ticket 08 验收记录

2026-09-08。产品提交 `d49eca5`，前置 02 已完成。

## 实现与范围

- 保留“系列图库”，标题明确“全部季”。搜索、按主体整理与打开详情只读取系列范围，接入要点击具体造型操作。
- 移除重复的“跨季复用”顶栏入口。本季卡片保留名称与一个本季编号，在原选图/删除操作旁保留简洁的“来源与使用季”或“来源有更新”入口，不恢复来源和首次正式编号的常驻文字段落。
- 来源详情展示来源季、使用季，并排展示本季采用图与来源主图。明确接受后才切换本季图片；沿用原 `/series-assets/gallery` PUT 的 `expectedSourceImageId`，服务拒绝已过时来源。旧图与本季修订仍留在原历史，来源主图不受本季修改影响。
- 统一只读目录 hook 供本季上下文和系列浏览复用；可见时每 15 秒刷新来源提示，显式操作进行中不重复发出请求。项目切换屏蔽过期响应。
- 使用季为服务读取既有正式使用记录与图库接入记录的投影，按项目去重，来源季包括在内。没有写入新实体/资产清单/编号，也没有改变来源接图事务或生产调度。
- 顶栏改用可换行 flex 布局、明确间距与底部分隔，分类和动作不再挤在中间三列。没有实现 03 拥有的“返回监听”按钮。

## 验证

- `npm run typecheck`、`npm run build` 通过；构建保留既有 chunk 大小提示。
- `node --test tests/series-gallery-service.test.mjs tests/series-production-authority.test.mjs tests/gallery-ui-contract.test.mjs`：17 项通过。包括跨季来源更新必须显式接受、过时版本拒绝、本季返修不发布到源季、接图重启幂等、正式资料来源、系列只读列表不接入本季、两季使用记录和 DTO 非法季号校验。
- 真实 Edge headless 使用生产 GalleryToolbar、GalleryStyleBrowser、SeriesGalleryDialog、来源详情和 useSeriesGallery。隔离 request 返回明确样本；图片使用 1px PNG 占位（不代表真实资产图片）。
- 浏览器验证 1291、1052、600 宽度顶栏无横向溢出，实际保留侧栏占用宽度；全系列筛选不发 PUT、不改本季图片；本季与来源双图并列；更新请求携确切 expectedSourceImageId；冲突失败不改本季图片；接入操作位于具体造型；第一季显示创建方，不能错误地接入自己。页面无异常。
- 图库截图：[1291](gallery-1291.png)、[1052](gallery-1052.png)、[600](gallery-600.png)；[来源对照详情](source-comparison-1052.png)。已人工查看 1052 布局及来源双栏对照。

## 复跑与限制

在仓库根目录启动 `node .scratch/ui-interaction/verification08/serve.mjs`，再运行：

```powershell
node .scratch/ui-interaction/verification08/check.mjs C:/path/to/playwright/index.mjs
```

隔离服务端口 4228，使用本机 Edge。没有改动用户样例/生产项目；真实服务测试独立临时目录覆盖图片字节、历史和来源关系，浏览器样本覆盖界面与调用契约。整轮用户生产链路仍由 15 承接。新使用季投影属于服务器代码，若现有后端不是 watch 模式，合入后需重启后端才能看到该字段；前端接受旧响应缺省字段。
