# 14: 统一图库异步生命周期与选择语义

**What to build:** 让图库所有异步读取只向当前项目、查询、筛选、generation 和会话提交结果；关闭或切换时真正取消无用工作，并让批量选择在变化后保持准确。

**Blocked by:** 06：统一项目图库目录、搜索和工作台完成度；07：稳定修订历史、导入目录和外部绑定分页；12：让灯箱按缩略图、预览、原图渐进显示；13：独立分页图片组历史并清除网格原图过载

**Status:** done

**Source:** [图库性能、正确性与安全改造规格](../spec.md)

- [x] 浏览、绑定、导入目标、回收站、图片组、详情和历史响应提交前验证完整请求上下文。
- [x] 项目 A→B→A、慢查询→快查询、旧加载更多→新筛选、关闭→重开的迟到结果均不能覆盖当前状态。
- [x] UI adapter 将 AbortSignal 传到独占读取；共享 single-flight 只有最后一个消费者离开时才取消。
- [x] 关闭图库不会停止后台出图、返修、衍生或其他仍有消费者的共享任务。
- [x] 删除、解绑、刷新和项目切换清理幽灵选择；Shift 连选一次性原子应用，不串行读详情、不留下半选。
- [x] 30 次开关图库和 100 次切换版本无重复订阅、无持续未结算请求和无持续线性内存增长。

## 完成证据

- 新增统一读取生命周期原语：独占读取按 key 中止被替代请求，提交门以单调版本同时绑定项目、查询、筛选、generation 与会话，共享详情读取按项目和图片 single-flight，并只在最后一个消费者离开时中止。
- 浏览、绑定、导入目标、回收站、图片组、版本、提示词详情、返修历史、预设与后台批次监视读取均向 adapter 传递 `AbortSignal`；写入操作未绑定界面关闭信号，关闭图库不会取消服务端出图、返修、衍生或其他消费者仍在使用的共享读取。
- 项目/筛选/会话在渲染与 layout 清理阶段立即失效，旧响应在提交 loading、error、分页或实体状态前再次验证上下文；覆盖 A→B→A、慢查询→快查询、旧页→新筛选和关闭→重开的迟到响应。
- 删除、解绑及其他已提交变更沿用统一失效入口清空选择，刷新显式清空选择，项目切换清空锚点和选择；Shift 范围选择并行准备全部资产，成功后只提交一次，任一准备失败时零提交。
- `node --test tests/gallery-read-lifecycle.test.mjs tests/gallery-selection.test.mjs tests/gallery-selection-limits.test.mjs tests/gallery-ui-contract.test.mjs tests/gallery-adapter.test.mjs tests/gallery-lightbox-progressive.test.mjs tests/gallery-group-history-pagination.test.mjs tests/gallery-revision-history-contract.test.mjs tests/gallery-import-service.test.mjs tests/gallery-revision-review.test.mjs`：57/57 通过，包含 30 次开关会话、100 次版本读取替换、共享消费者中止语义和原子选择失败回滚。
- `npm run typecheck`、`npm run check:gallery-modules`（`NODE_MODULE_SYNTAX_OK=711`，服务端入口可导入）和 `npm run build` 均通过；构建仅保留既有的大 chunk 提示。
- 补丁范围门禁：27 个文件、753 行（+623/-130），上限 28 个文件/1100 行，0 条范围警告；未调用模型、未发起付费生成、未访问或修改生产项目 `project-8cfc144c8daa`。
