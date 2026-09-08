# 图库布局定向验收

2026-09-08，正式组件 checkpoint `30b332a`。

执行：`node .scratch/ui-interaction/verification-gallery-layout/check.mjs`。

脚本使用 Vite 内存构建正式 GalleryToolbar、GalleryStyleBrowser、GallerySelectionBar 和实际全局 CSS，以独立 headless Edge 渲染；不监听端口、不切用户浏览器、不读写项目数据、不调用模型。夹具图片是明确标识的 SVG，动作回调用于验证 UI 接线，不代表后端返修/预设执行验收。

通过：
- 1130、1052、600 宽度无横向页面溢出，导航操作位于筛选上方，控件不越出视口。
- 默认形态无图时选本实体有图造型；默认形态不存在时可用 coverImageId；默认形态有图时优先它而非第一个造型。
- 主体卡点击进入造型；没有重复“查看造型”按钮和卡片删除入口。
- 无选中不渲染底栏；选1张显示底栏，Shift 连选得到3张，返修和应用预设回调可用，取消后底栏消失。
- 无浏览器 pageerror。1052 和600截图已人工查看。

现有定向验证：`npm run typecheck`；`node --test tests/gallery-ui-contract.test.mjs tests/gallery-selection.test.mjs tests/gallery-selection-limits.test.mjs`（10项通过）。

实际完整 GalleryDialog 的4173现场验收由主线程负责，包含其它线程同期修改的来源和详情菜单。
# 4173 实际工作台补验（2026-09-08）

本轮按反馈移除常驻的卡片删除与来源入口、重复查看造型和空批量栏，提示词改为直接展示；未提供提示词的导入版本明确说明，来源有更新时仍可比较和接受。布局与收纳封面在真实 4173 季级图库中可见，已在可见浏览器检查：林舟两种造型收纳后仍有图片封面，顶栏两层、无空底栏、无重复按钮，未出现衍生列表错误。

实际服务的旧衍生 GET 触发不必要的运行素材更新，修复与真实调用回归见 `../verification10/derivation-list-read-boundary.md`。修复后四个真实项目的衍生 GET 均为 200、空数组；项目列表保留四项。

开发工作树中的 shared-assets 目录还受到 Windows 观察句柄限制。停服后比对证明运行副本完全等于已记录的自带清单，只有九份自带提示词落后于 engine/assets，无新增或删除、无人工改写。`repair-preview-assets.mjs` 先 dry-run，再备份旧文件与清单到系统临时目录，逐文件校验身份和 SHA 后原子更新；最后整树等于 engine/assets，原 workspace.initialize 通过。未更改项目、剧本、资产图片或项目运行素材。这个脚本是本次预览环境的离线修复记录，没有改动产品目录替换事务，也没有声称解除 Windows 目录观察限制。

同源演示 `http://127.0.0.1:4173/__demo/` 使用独立数据，已提供完整队列、图库与返修历史案例。具体证据见 `../../ui-demo/README.md`。TypeScript、图库 UI/selection 定向检查和正式构建通过；没有重新跑全量。
