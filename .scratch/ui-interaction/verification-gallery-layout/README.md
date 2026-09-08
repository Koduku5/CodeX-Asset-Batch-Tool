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
