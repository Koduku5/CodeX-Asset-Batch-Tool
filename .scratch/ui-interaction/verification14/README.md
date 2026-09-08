# Ticket 14 图库交付导出验证

2026-09-08；独立分支 `codex/ui14-gallery-export`，基于根分支 `ebcdb09`。核心提交 `e6b9d84`。

## 实现合同

- 正式图库顶栏增加“导出图库”。调用桌面 `exportGallery({projectId})`，不接受前端传入目录、筛选条件、图片 ID 或文件名。
- 原生桥复用 `Microsoft.Win32.OpenFolderDialog`。取消时直接返回 `{canceled:true}`，不调用写入端点。选择后通过已有 `CreateNativeRequest` 向 `POST /desktop/projects/:id/export-gallery` 传递原生选中的 `destinationRoot`；服务端验证 native capability token。
- 服务读取完整本季 `listStyles`，只读取真正 `isCurrent` 的组图片，主图还必须等于 `style.currentImageId`；不使用 `coverImageId`。本季接入的跨季图片包含在内，不遍历整个系列，也不按旧输出目录拼交付。
- 目录为 `项目显示名/{角色,群演,场景,道具,生物,未分类}/图片`，文件名为 `本季ID_名称-补充用途.png`，主图无用途后缀。无正式 ID 的外部图片不伪造编号；外部绑定后的名称和分类取实际绑定。
- 当前图库持久图片合同为校验过的 PNG blob。导出复制其原始字节并保留 `.png`，不会把已在导入时规范化的 PNG 冒充上传前的 JPG，也不在导出时转码、缩放或压缩。
- 名称含非法字符、保留设备名、尾随点/空格以及完整交付文件名重复时明确失败。已有同名项目文件夹整次拒绝，不覆盖、不合并、不加序号。
- 写入前逐项验证图库 SHA/size，写入时再次比较冻结内容；目录链拒绝链接。目标目录和文件排他创建；失败只删除本次创建的已知文件和空目录，不递归删除用户目录。
- 服务通过既有 `security.openDirectory` 打开完成目录。打开失败返回 `opened:false`，UI 提示已导出及路径，避免把成功写盘说成失败并重复导出。

## 已完成验证

- `node --test tests/gallery-delivery-export.test.mjs tests/desktop-gallery-export-route.test.mjs tests/desktop-api-batch-routes.test.mjs`：20 项通过。图库用例使用真实图库收据、blob、current 状态、导入/绑定和回收站服务；跨季用例执行真实 `sync/take`。
- 清单包含五类资产、未分类外部图、绑定外部图、两个独立保存预设的补充组；先生成多个版本再明确采用指定版本，断言导出字节。过滤为空页不影响导出；待审返修、旧版本和已删图不进入交付。
- 跨季未接入时导出为空；`take` 后真实本地图进入交付，字节一致。
- 校验非法名称、重复目标、目标文件夹已存在、源字节变化；失败不覆盖已有文件，不留下本次部分交付。
- 原生 HTTP 路由拒绝缺 native token、拒绝前端额外指定图片范围；从项目 metadata.displayName 取目录名；覆盖目录打开成功与失败。
- `npm run typecheck` 通过。
- `dotnet build desktop/PromptStudio.Desktop/PromptStudio.Desktop.csproj -c Release --nologo` 通过，0 编译错误，包含 renderer build。Vite 仍提示既有大 chunk。
- `check.mjs` 用真实 Edge headless 打开正式按钮组件，未注入任何桌面桥。1052/600 宽度没有横向溢出、无 pageerror；按钮禁用且 title 明确桌面能力要求。截图为 `browser-1052.png`、`browser-600.png`。

## 尚未证明

此环境 CUA 的原生计算机 API 不可用，iab/edge 浏览器入口也返回 unavailable；后续仅使用隔离 headless Edge 验证普通浏览器能力降级。**没有完成真实桌面窗口内选择目录／取消对话框的交互验收，不把模拟 bridge 或编译成功当作原生验收。** Ticket 最后一项仍未勾选，状态留给根代理在原生手工验收后确认。

原生验收步骤：在新编译的桌面工作台进入有已采用图片的图库 → 点击导出 → 先取消，确认没有新目录；再次选择空目录，核对浅层文件、自动打开目录和成功提示；再次选相同目录，确认明确提示冲突且原文件不变。

隔离浏览器复查：运行 `node .scratch/ui-interaction/verification14/serve.mjs`，再以 Playwright 库入口为参数运行 `check.mjs`。服务端口 4244，不读取或改写用户项目。


## 原生补验状态（2026-09-08）

已实际调用 computer-use 的 node_repl＋@oai/sky 初始化，但在列出窗口前返回运行时路径错误；重置会话后重试一次仍失败。本次没有操作桌面或产生交付文件。原生目录选择、取消无交付、完成后打开目录仍未验证，本票保持未完成；未以模拟 bridge 代替原生验收。简要记录见 [native-attempt.md](native-attempt.md)。
