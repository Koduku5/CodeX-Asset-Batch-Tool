# 任务 06 验证记录

基准：`1f38cdb40b7f35086996987aaf7e65883b90c589`。分支：`codex/t06-image-derivation`。日期：2026-09-07。

最终全量修复已完成：Node **2,644 项，2,640 通过、0 失败、4 项平台相关跳过**；Python **315 项通过**。类型、构建及 618 模块语法检查通过。此前失败的修复、最终日志与补充布局证据见 [全量回归修复记录](t06-full-regression-fixes.md)。下文保留先前各阶段的测试结果，不能以首轮失败计数替代此次最终结果。

## 实现范围

- 从实际选定的主图、三视图、补充产物或有效历史版本创建独立产物。快捷预设文字可编辑，也可以自由填写要求；提交冻结文字、比例、具体图片 ID、内容摘要和产物身份。
- 两份同用途产物有不同持久身份。返修只增加本产物候选；首个有效结果自动成为当前图片，后续采用仅改变本产物当前选择。已采用及未采用历史均可继续衍生。
- 制作来源与返修父版本分别保存。活动任务保护实际参考图片；完成后的来源删除不连带删除独立产物，主图删除后仍可通过造型封面进入剩余产物。
- 复用既有执行队列、CLI、应用执行通道、归档和恢复。新任务为 v5，执行回执为 v4，索引为 v8。已有三视图组仅按已知归属集中读取，不推测拆分，不修改不可变回执，也不增加历史数据迁移工程。
- 普通项目及跨季项目保持正式身份与文件边界，不创建正式资产或造型，不写 Excel；任务 07、08 未实施。

## 验证结果

| 检查 | 结果与限制 |
| --- | --- |
| 类型检查 | `npm run typecheck` 通过 |
| Node 语法 | `npm run check:node-syntax`，最终 618 个模块通过 |
| 构建 | `npm run build` 通过；保留已有 three-vendor 大于 500 kB 提示 |
| Python 全量 | 使用项目已配置 Python，130 + 185 = 315 项通过 |
| Node 全量首轮 | 2,636 项：2,553 通过、79 失败、4 跳过；该轮早于最终定向修正，不能视为最终全绿 |
| Node 最终全量 | 2,644 项：2,640 通过、0 失败、4 项平台相关跳过；退出码 0 |
| 本票最终定向回归 | 6 个测试文件共 81 项全部通过；恢复一致性另 6 项全部通过 |
| 列表和采用定向复测 | 15 项：14 通过；唯一失败为下述已在基准复现的 same-bytes 恢复断言 |
| 大列表与恢复关系 | 1,000 版本分页、10,000 图片投影及回收站关系一致性定向通过 |
| 实际界面流程 | 完整公开 UI 流程通过，桌面及 390 px 无横向溢出，深色界面、键盘返回及来源删除后的继续操作通过 |

Python 命令使用 `KA_PYTHON_RUNTIME=D:\skill\CodeX-Asset-Batch-Tool\.venv\Scripts\python.exe`，测试包装器禁用字节码写入。最初随运行环境提供的 Python 缺少 ortools，其失败不作为最终 Python 结果。

本票定向命令：

```powershell
node --test --test-concurrency=4 tests/gallery-independent-products.test.mjs tests/gallery-derived-groups.test.mjs tests/gallery-api-routes.test.mjs tests/gallery-revision-service.test.mjs tests/gallery-ui-contract.test.mjs tests/modular-architecture.test.mjs
node --test --test-name-pattern='restore rejects relationally inconsistent' tests/gallery-group-lifecycle.test.mjs
```

其中独立产物服务测试覆盖实际 CLI claim/completion，以及应用服务持有的执行通道 claim、重试、settle 和重新读取；覆盖不同 PNG 字节的采用、单版本和整产物删除/恢复、四个生命周期崩溃窗口、跨季正式文件保持不变。图片提供者的结果和证据受测试控制。另一次更宽的重复定向运行在完整生命周期文件执行期间主动停止，其结果不作为整组通过依据；该轮停止前的外部图片返修链 9 项均通过，最终采用上述收窄命令获得完整结果。

## Node 首轮失败的处置（后续已扩展全量修复）

本票引起的 API 可选字段转发、索引版本断言、产物当前版本错误码、直接列表投影缺少组状态和回收站稳定输出路径冲突均已修正。两处资产表测试样本的字段与现有正式资产合同同步，定向 18 项通过。

使用 `git archive 1f38cdb` 生成只读内容快照，按 UTF-8 解压后运行限定测试，未使用当前实现替换基准源码。基准归因复核计数为 25 项、9 通过、16 失败，包含两个失败父测试。

| 首轮失败类别 | 对照证据 |
| --- | --- |
| image-generation-receipt 的 built-in queue loading | 基准同样在创建正式资产样本时报 `FORMAL_ASSETS_INVALID`；同文件大量失败有相同样本创建堆栈，未逐项重跑全部基准用例 |
| image-queue-asset-source 的五项 | 基准五项原样复现，正式资产信封或条目字段合同不匹配 |
| image-queue-json-source 的样本失败 | 与正式资产字段拒绝相同类别，未单独进行基准复跑，不宣称逐项已证实 |
| pending-rebuild-candidate-freeze 的三项 | 基准三项原样复现，样本建立时正式资产合同拒绝 |
| gallery-import-service 的 approved queue | 基准原样复现 `IDENTITY_SEAL_INPUT_INVALID` |
| imagegen-app-server-attempt 的两个生命周期子测试 | 基准原样复现：实际 terminal snapshot missing，预期 lifecycle incomplete |
| react-desktop-layout 的两项 | 基准原样复现 CSS/界面文字正则断言失败 |
| gallery-service 的 same-bytes committed recovery | 当前单独复测失败；基准同名用例也在最后切换当前版本时报告 Missing expected rejection |
| screenplay-project-deletion-cross-owner 的 peer supervisor deletion | 基准单独通过，当前单独复测也通过；仅全量中出现，原因未确认，不归类为已证实基准失败 |

首轮仅完成归因，未完成全仓测试修复。用户随后明确要求修复全部失败，已继续处理，最新修复和验证记录见 `t06-full-regression-fixes.md`；下文首轮结果保留为过程证据。沙箱 `spawn EPERM`、中文文件名解压错误属于测试准备问题，已排除。

完整原始日志保存在本机 `C:\Users\liuzhuonan\.codex\visualizations\2026\09\07\01a0799d-91a0-7093-898a-e4f950c980f7\t06-verification\`，包括 `t06-node-full.log`、`t06-python-project-runtime.log`、`t06-baseline-review.log`。

## 公开界面证据

- `t06-ui-server.mjs` / `t06-ui-entry.tsx` 加载正式 GalleryDialog、GalleryAdapter、返修 hooks、服务路由和 GalleryRevisionSupervisor，隔离项目在系统临时目录中。
- `t06-ui-fixture.mjs` 只在提供者边界生成 1×1 测试 PNG，通过真实 CLI 写入生成证据并完成任务。截图中的色块用于核对图片身份和流程，不是生成质量证据。
- `t06-ui-check.mjs` 用 Edge/Playwright 实际点击：同源 A/B 两份三视图 → A 连续返修两次、B 一次 → 采用 A 较早版本 → 从该版本继续衍生 → 从未采用版本继续衍生 → 精确来源跳转 → 删除来源后重新打开产物。
- `t06-ui-evidence.json` 保存实际提交、任务、组归属和最终选择。截图为 `t06-ui-desktop.png`、`t06-ui-mobile.png`、`t06-ui-source-deleted.png`；已经视觉检查。
- harness 依赖本机提供的 Playwright 包路径，使用固定端口 4206。复现时先在仓库根目录启动 `node .scratch/season-gallery/t06-ui-server.mjs`，再运行 `node .scratch/season-gallery/t06-ui-check.mjs`；每次复现使用新启动的服务和隔离项目。验收服务已停止。

## Standards

基准到实现提交及最后三文件增量均已独立审查：无剩余 Standards 发现。完整产物输出恢复、崩溃恢复及稳定输出路径冲突检查符合现有文件所有权边界；直接列表投影回退未放宽持久记录校验。

## Spec

独立审查未发现剩余 Spec 问题。前轮 Prompt 重绘产物归属问题已修复并经实际发布验证；来源删除后的产物访问和恢复问题已关闭。服务流程证明普通与跨季边界，公开 UI 验收使用普通项目，未宣称真实图像生成质量。

上述本票审查的 Standards：0 项剩余发现；Spec：0 项剩余发现。后续全量修复及增量复审见 `t06-full-regression-fixes.md`。Node 全量首轮的失败按上文保留，最终全量已零失败，不与两轴代码审查结论混同。
