# 既有布局检查与文件体量门槛

Status: ready-for-agent
Blocked by: none

基线日志 010-baseline-ui-red.log 复现三个布局检查与两个体量检查失败。git show 97847d1 明确模板取消 physicsDockMotion，改为 prompt-template-fields 等高布局；9b5af9f 外边距改为 12px；路由添加 prompt-route-editor。故保留现有产品布局与长按排序功能，修正过期检查。另本次恢复修复使 coordinator 超出已有上限 7 行，须收回结构预算。

分阶段 GATE（用户已授权测试发现后的保功能修复）：

- 011 Local Fix / Local Fix Only：仅 react-desktop-layout.test.mjs，预算 20 行。检查实际字段容器、滚动、排序接线和现有间距；不恢复用户主动取消的动效。
- 012 Local Fix / Staged Refactor：pending-asset-dialog 的纯编辑说明移入既有 pending-asset-records；3 文件，预算 110 行。无状态/回调/文案变化，结构测试跟随展示组件，保留三种决定完整提示。
- 013 Local Fix / Staged Refactor：将纯预设保存状态提示拆成展示组件，2 文件，预算 90 行。重试及恢复按钮原回调、无障碍角色和所有状态保持不变。
- 014 Local Fix / Staged Refactor：将无闭包依赖的 scheduler runtime reconciliation 原样移出 coordinator，2 文件，预算 30 行；仍由原 coordinator 调用，禁止改变账号/容量/世代权威。

各阶段保存对应 rollback/011..014 修改前快照、正反补丁、哈希及恢复脚本。验收现有布局、模块边界、coordinator 恢复回归、TypeScript 和构建；不放宽行数上限。不通过则针对该阶段回滚或重新定位，禁止跨模块追加行为。

015 Local Fix / Local Fix Only：前一条严格 class 匹配修正后暴露同一测试的其他过期布局断言：范围选择器现在直接放在 CardHeader 中，未再传给 SectionHeading.action；操作/预览区使用 prompt-route-operations 与 prompt-route-preview 容器样式，不再写旧的最小高度和列宽。1 文件 6 行，检查实际 scope/commitModule 接线、三段列宽和预览组件接线；源 UI 不变。单独保留 rollback/015-route-layout-assertion。

015 复核追加：8b5cb35 将预设管理移到衍生侧栏，使 setSelectedModuleId/setModule 成为可选回调；同一测试仍要求必选语法。追加 4 行更新为现有可选调用接线。该阶段总预算 20 行，继续不改产品行为。
