# 实际季级图库衍生列表 500

2026-09-08，基于 `9b31e89`。

实际 4173 两季项目 `project-d113885714c2`、`2-a453db54-fce171da6825` 的衍生列表均 500，返修列表均 200 空数组；重启后仍复现。直接创建相同软件根的服务工厂，ensureReady 取得原始异常：`shared-assets → shared-assets.backup-UUID` EPERM rename，路径为 `runtime-materialization:104 → shared-assets-initialization:75 → server-service-foundation:13`。ready gate 会在失败后清除 promise，持续失败来自反复初始化冲突，不是拒绝 promise 永久缓存。

衍生列表特有的错误边界位于 `gallery-revision-service.mjs` 的 derivation `resolveProject`：每次读取都会 materializeProjectRuntime，它先 initialize shared-assets，再同步项目运行素材。空列表根本不需要这些写操作。真实冻结新输入的 `prepareDerivation → resolveSelection → gallery-revision/selection.mjs` 已独立执行 materialize。因此最小修复只移除读 resolver 中的重复 materialize，保留项目 ID 校验、规范根与根身份校验。

没有放松 store/queue/progress 校验，没有更改批次状态、删除任务或迁移用户数据。等待引用的旧需求在真正准备新输入时仍会走既有初始化边界；已冻结任务查询和幂等重放不重新更新运行素材。真实 shared-assets 的预览恢复由根任务单独处理，此补丁不绕过整个服务的 initialize 要求。

## 回归证据

- 新增 `tests/gallery-derivation-read-boundary.test.mjs` 两项，旧代码均先红：真实 createServerServices、真实 Gallery API 路由下空衍生 GET 触发 runtime EPERM；已有冻结批次查询同样触发不必要更新。
- 修复后新两项与 `gallery-revision-service.test.mjs` 共 30/30 通过，约 1.94 秒。
- 服务组合回归断言空返修与衍生均 HTTP 200、空数组、runtime 调用数为零。
- 有真实主图的保存预设新建仍调用 materialize；之后模拟素材不可用，已冻结列表及同请求重放仍可读取且队列完全不变；不同请求新建仍明确拒绝，原批次与队列保持原样。
- 修复后直接用同服务工厂只读查询实际软件根，不调用 ensureReady、不启动 executor：projectIndex 扫描到的四个项目 `1-2-f8a65e2b-a5da5896e6ea`、`1-6b86b273ff34`、`2-a453db54-fce171da6825`、`project-d113885714c2` 均返回空衍生列表。没有项目 store 不兼容证据，也没有通过重置项目解决。
- `git diff --check` 通过。4173 服务重启与浏览器最终验证由根任务执行；本子任务未开新端口或重启用户服务。
