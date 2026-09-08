# 本轮联合回归执行记录

本目录只记录验证，不代表 Ticket 15 完成。Ticket 14 的原生 Windows 目录选择/取消仍未实际验收。

- 开始时间：2026-09-08 13:51:50 +08:00。
- 初始 HEAD：`64424567b0a1ed8c1bcbe73bd2c179f4024e412d`；开始时工作树干净。
- 首次命令：`npm run check`。
- 完整原始日志：`.local/ui-final-check.log`（本机保留，不把大型输出纳入 Git）。
- 未调用真实模型、外部付费 API 或生成服务，只执行仓库默认检查命令。

## 环境与续跑

首次检查退出码 1，停在 `check:python-dependencies`，自动选中的 Codex bundled Python 缺少锁定依赖 `duckdb==1.5.5`。版本一致性（2.0.0）、Node 模块语法（667 个）和服务端导入已通过。

找到已存在的主仓库 `.venv/Scripts/python.exe`，本次进程设置 `KA_PYTHON_RUNTIME=D:/skill/CodeX-Asset-Batch-Tool/.venv/Scripts/python.exe` 后，重跑依赖检查通过；没有安装或修改全局/bundled Python，也没有放宽依赖契约。原失败完整保留在同一日志中。

随后按原 check 顺序，从剩余阶段续跑：

```text
npm run check:engine-python
npm run check:engine-powershell
npm run check:packaging-powershell
npm run typecheck
npm run build
npm run test
npm run check:desktop
```

其中 Python 编译、两组 PowerShell 语法、类型检查和前端构建已通过。Node 汇总失败，清理未自然结束；Python 测试与桌面构建随后独立续跑，见下文。没有重复执行全量。

## 运行中工作树变化

Node 测试运行期间，根代理合入完整队列原位编辑的前端变更。13:57:13 记录 HEAD 为 `bfb0cccf60a1029f42fd3a295a5d4ddb710955c9`，相对初始基线只改变以下四个文件：

- `src/ui/features/workbench/production-queue-asset-header.tsx`
- `src/ui/features/workbench/production-review-actions.tsx`
- `src/ui/features/workbench/production-workbench-evidence.tsx`
- `src/ui/features/workbench/production-workbench.tsx`

没有重新启动全量。这次执行是以初始 HEAD 启动并跨过上述前端合并的一轮检查，不能宣称所有测试都对应固定最终 HEAD。该四文件的新交互验收由其作者单独执行，根代理随后补类型检查与构建。

## 独立续跑的剩余阶段

因 Node 回执测试未退出，原 `npm test` 的 `&&` 链没有进入 Python，外层 check 也未进入桌面构建。保持同一已验证项目 venv，单独执行尚未执行的两阶段，没有重跑 Node 全量：

- `npm run test:python`：退出码 0；根 tests 136 项通过（29.089 秒），evidence compiler 190 项通过（24.181 秒），共 **326 项通过，无失败**。日志 `.local/ui-final-python.log`。
- `npm run check:desktop`：退出码 0；桌面 Release 构建成功，0 警告、0 错误（6.36 秒）。其中 renderer 构建另有现存 Vite 大分块提示，不是 C# 编译警告。日志 `.local/ui-final-desktop.log`。

14:28:09 最新 HEAD 为 `70ad0c4b87f3c4ef934a83ebfac7624d615fa3a6`；相对前述 bfb0ccc 又合入三个相同队列前端模块的交互完善，以及 Ticket 14 原生验收阻碍文档。没有运行中后端改动。上述独立续跑与最初静态检查不保证同一固定 HEAD，最终前端交互检查由根代理汇总。

## Node 汇总与清理挂起

默认 runner 将临时文件放在本工作树 `.node-test-tmp/run-2kXOc0`。全量 Node runner PID 54148；`image-generation-receipt.test.mjs` 子进程 PID 52140 于 14:02:57 启动，14:20 仍存在，累计 CPU 约 6.84 秒且没有子进程。另一个 `screenplay-pipeline-supervisor.test.mjs` 曾持续计算并已自行退出。Node 按文件顺序报告，最后可见输出停在 identity-seal 测试，不能据此认为后面的文件没执行。

另一代理定位到回执 fixture 几乎已经清理完毕，只剩两处普通目录；`readdir` 均返回 `EPERM / scandir`，路径长度分别为 238 与 291，因此不能只归咎于超过 260 字符。原生 `fs.rm` 的 `maxRetries: 10` 在递归层级放大重试，导致 CPU 很低但长时间不退出。按协调决定，14:32:12 仅停止准确的回执子进程 52140，保留 `.local/ui-receipt-cleanup-process.json`。没有停止仍在执行的其他测试。

Node 随后报告 **2707 项：2622 通过、81 失败、4 跳过、0 取消**，耗时 2228015.5527 毫秒。失败数含被中断的回执测试文件；该文件不能算正常执行完成。原始失败详情保留于 `.local/ui-final-check.log`，结构化索引为 `.local/ui-final-node-failures.json`（76 个详细失败块，父子汇总与块数量不相等）。

测试子进程全部退出后，wrapper `tools/run-node-tests.mjs`（PID 5500）再次停在同一临时树的递归清理。14:39:36 保存 `.local/ui-runner-cleanup-process.json` 并准确停止它，外层记录 `STAGE_EXIT=test CODE=-1`。故本轮默认检查明确未通过且未自然收尾，不能用后面的定向绿灯覆盖这段事实。

## 失败分组与定向复核

- 大多数失败指向图库 `.publish-candidate`、`.gallery-current.candidate` 等临时目录的 `EPERM / scandir`。另有一次共享资产目录 `EPERM / rename`。图库目录与精确文件操作的共同原因交由另一代理调查，本记录不提前归类为环境问题或功能通过。
- 独立、同长度临时根 `.node-test-tmp/run-diag06` 执行 `node --test --test-timeout=60000 --test-name-pattern='complete season export' tests/gallery-delivery-export.test.mjs`：1 项失败，18.64 秒，仍为 `EPERM / scandir`。日志 `.local/ui-final-export-repro.log`；未复用正在清理的全量临时目录。
- `desktop-sidecar-security.test.mjs` 两处全量出现 HTTP 500。按相同测试名称分别用系统临时根、同长度工作树临时根定向执行，两次均 2/2 通过；临时服务端错误记录器未捕获错误，随后移除。接口仍按原合同返回 200，不将合法设置入口改为禁用。原 500 尚无明确根因，不能宣称已修复。日志 `.local/ui-sidecar-diagnostic.log`、`.local/ui-sidecar-long-path.log`。
- 模块行数限制失败：`managed-codex-thread-lifecycle.mjs` 1339 > 1327、`server-services.mjs` 666 > 665、`gallery-types.ts` 575 > 550。尚需按模块边界处理，未放宽阈值。
- 其余图库精确移除和根替换竞争断言仍交由对应文件操作诊断核对。

## 已证明过时的契约断言

仅调整测试以匹配已批准的 06 行为，并保留原本有意义的约束：

- 监听的旧 Excel 恢复由 `completionRecoveryRequired` 决定；存在现代 `productionPublication` 时必须回工作台，不能绕过锁定。除更新两处源码检查外，新增 idle / publishing / failed / published 的真实 action 调用断言，确保不触发旧 Excel 生成。
- `getStatus` 新增独立的 `productionPublication: null`，冻结剧本本体未改变。测试显式断言该值为空，再对冻结内容做完整比较；仍验证换稿被拒绝。
- 后续建队的路径包含“重建版本 / epoch”。造型身份断言移到实际造型层，新增版本目录与旧图字节保留检查，没有放松身份稳定性。

定向命令与结果：

```text
node --test --test-timeout=60000 tests/react-desktop-layout.test.mjs tests/workbench-command-center-state.test.mjs tests/screenplay-explicit-workbench-stop.test.mjs tests/production-publication-status.test.mjs
# 43 passed / 0 failed；.local/ui-final-contract-retest.log

node --test --test-timeout=60000 --test-name-pattern='new production queue separates|run start freezes the complete' tests/gallery-entity-catalog.test.mjs tests/screenplay-pipeline-supervisor.test.mjs
# 2 passed / 0 failed；.local/ui-source-contract-retest.log
```

这 45 项定向通过不能替代原全量失败，也不消除 Ticket 14 原生目录选择/取消的验收缺口。本目录不更新任何 ticket 为 done。

## 模块上限的有界修正

根代理明确授权处理三处行数超限后，按 `code-quality-workflow` 执行三个独立的 Local Fix / Staged Refactor：证据是原全量的明确上限失败，前置基线为 `3c88557`；每阶段仅原模块和一个独立职责文件，预算 2 文件、200 行以内。不改变导出合同、返回值、错误、队列互斥顺序、DTO、持久化格式、功能入口或测试上限。新文件保留原代码，原入口保留导出；回滚可逐项 revert 对应提交。没有删除功能，未扩展到其他热点模块。

| 提交 | 提取职责 | 范围检查 | 定向验证 |
| --- | --- | --- | --- |
| `93d9060` | 托管线程的 clone / control-safe 字符串校验到 `managed-codex-workspace/thread-input-validation.mjs` | 2 文件，54 行变更 | `managed-codex-thread-lifecycle.test.mjs`，49/49 |
| `22d4263` | 项目修改的内置出图与 task runner 嵌套准入到 `builtin-generation-mutation-admissions.mjs`，原服务入口 re-export | 2 文件，59 行变更 | 项目 API 协调、运行中项目删除、服务恢复 3 文件，26/26 |
| `e7f9718` | 图库批次运行状态 DTO 到 `gallery-batch-types.ts`，原类型入口 re-export | 2 文件，194 行变更 | gallery adapter + modular architecture，27/27 |

每阶段执行 `check_patch_scope.py --preset staged-refactor --staged --fail-on-warning`，均无范围警告。暂存范围只含本阶段文件，未纳入另一代理的 reader 验证文件。类型检查 `npm run typecheck` 和 `npm run check:server:imports` 通过；三处模块上限现均通过。日志为 `.local/ui-lifecycle-extraction.log`、`.local/ui-admissions-extraction.log`、`.local/ui-module-extractions-retest.log`、`.local/ui-gallery-types-typecheck.log`。没有重复全量。

为核对 sidecar 500 的并发假设，另外以 4 个独立 Node 进程、同长度工作树临时根并行执行那两条原测试，共 8 项全过，日志 `.local/ui-sidecar-stress-{1..4}.log`。临时 diagnostic logger 与其导出已移除。这只能说明定向与该并发条件下未复现，仍不能替原全量 500 指定未经证明的原因。

## 共同文件操作修复后的失败文件复测

2026-09-08 15:18:14 +08:00，以干净工作树、固定产品代码 HEAD `7904546913a8eecd6f76be080f3460443afbffdc` 启动。该基线已合入 Windows watched-directory 退役修复 `fe65be0` 与 receipt fixture 有界清理修复 `479d999`。本次只从原失败 JSON 按文件去重得到 26 个文件，以 `node --test --test-concurrency=4 <原失败文件列表>` 重跑；未调用 `npm run check` 或扫描其余测试文件。

继续使用同一既有项目 venv，TEMP/TMP/TMPDIR 指向工作树下新创建的 `.node-test-tmp/run-cMTRQA`，保留工作树被监听及其路径深度条件；没有复用先前 delete-pending 目录或停止用户预览。文件列表、命令参数、基线和开始时间保存在 `.local/ui-failed-files-retest-manifest.json`，新日志 `.local/ui-failed-files-retest.log`，原日志不变。运行中先合入规格文档 `c062b56`，15:29 又观察到阅读器布局提交 `a73046e`（仅 `production-evidence-reader.css` / `.tsx`），没有后端实现变化；这轮以 7904546 启动并跨过该前端合入，不把它描述成最终 HEAD 的固定完整执行。

前段可见 actor shared-assets 初始化、两处 sidecar 接口、完整季导出及大部分精确文件操作通过；`gallery-derivation-batches` 的 ten independent people 场景出现失败，在独立同长度临时根单条执行后 1/1 通过（55.6 秒，`.local/ui-derivation-failed-case.log`），因此等待原错误汇总，不提前声明原因。

`gallery-group-lifecycle` 大型故障矩阵持续每 10–20 秒推进；其 delete crash replay 的 candidate sync、backup namespace install、backup target identity journaled 三窗口失败，其前后其他窗口通过。交共同文件操作修复者诊断，没有中断当前 runner。后续还合入 `b661a9b` 的工作台阅读区域与验证资料，变动仍在前端及其文档；本轮后台进程均已载入原后端。

本轮自然结束：**749 项，702 通过、46 失败、1 跳过**，1409620.9911 毫秒（23 分 29.6 秒），退出码 1。没有杀任何测试进程，也没有再次出现原 receipt 和 wrapper 清理挂起。42 个详细错误块保存于 `.local/ui-failed-files-retest-failures.json`，父测试汇总造成其数量与 46 不同。

详细块分组：

| 数量 | 实际错误 | 后续处理 |
| --- | --- | --- |
| 17 | workspace `.shared-assets` / `.creating-*` / 项目 → `.deleting-*` 目录 rename EPERM | 已有普通有界退避仍失败；改进测试临时树隔离，保留 Windows 观察句柄失败边界 |
| 14 | gallery 原子 JSON `.tmp` → 状态文件 EPERM，包括衍生和故障窗口 | `f32da9a` 的已验证短暂共享冲突重试；不把它与持久目录观察句柄混为一谈 |
| 8 | gallery fault-hook 目录替换后 ENOENT 或预期拒绝标志未命中等次生断言 | 对应作者核对 hook 的真实 rename 及置位时机，保留防越界断言 |
| 1 | receipt fault-hook 的目录 rm 返回 ERR_FS_EISDIR | 与 hook 的失败目录替换一起核对 |
| 1 | 外部图库 fixture 直接建队被 PRODUCTION_REVIEW_REQUIRED 拒绝 | 补真实审核锁定，保留生产 guard |
| 1 | workbench-app 515 > 500 facade 上限 | 工作台作者按职责提取，不提高阈值 |

17 项 workspace 错误中，4 项“项目删除失败”的 cause 均为进入 `.deleting-*` 时 rename EPERM，尚未执行递归删除；其中一个测试在失败结束后还产生“当前任务未持有流水线锁”的异步拒绝。该异步失败保留于原日志，不能把初始失败仅描述为测试断言变化。

## Windows 目录观察边界与默认测试临时树

独立最小实验 `.local/ui-workspace-rename-probe.mjs`：系统临时目录内创建 `source/nested`。只有父目录 watcher 时 rename 通过；同时保持 nested watcher 时，普通 rename 返回 EPERM，现有 handle-bound `moveDirectoryNoReplace` 返回 EACCES；关闭 watcher 后同一原目录立即可移动。与另一代理的独立复现一致。现有 workspace rename 已有 8 次指数退避，增加重试不能解除持久观察句柄。

Microsoft [FILE_RENAME_INFORMATION](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/ntifs/ns-ntifs-_file_rename_information) 说明了目录后代存在打开句柄时的 rename 限制；POSIX rename 标志用于替换目标，并不授权绕过源子树的所有占用。没有把业务的原子目录事务改为 copy/delete，没有扩大删除权限或关闭用户预览，也未把某个编辑器进程当作未经证明的句柄持有者。

原 runner 于 `b494961` 引入，提交及 `node-test-runner.test.mjs` 明确约束是每轮隔离、三临时环境变量一致和四路并发，未要求测试树必须位于仓库。其 `.node-test-tmp` 已在 gitignore，Vite 配置 root 为 src/ui；没有证据证明某个具体 Vite 实例是持有者。因此采用环境隔离修正，保持观察句柄场景的显式验证，而不从业务文件操作删除防护。

`2639446` 将默认 runner 临时树放到 `realpath(os.tmpdir())/ka-node-tests-*`，每轮 `mkdtemp` 独占；cwd、测试发现及四路并发不变，TEMP/TMP/TMPDIR 统一。清理前检查绝对父目录、固定前缀、非链接目录及初始 dev/ino，拒绝清理身份变化后的目标；仅删除本轮自建树。新的真实最小子 runner 测试验证成功/失败退出码、不同 run 根、工作目录、环境变量和清理后邻居保留，**2/2 通过**，日志 `.local/ui-node-runner-isolation-retest.log`。首次嵌套测试继承 Node 测试上下文导致 fixture 没执行，测试 harness 去除该上下文后才完成验证；产品 runner 没有为此修改行为。

范围与限制：没有迁移个别测试显式写死的 `.node-test-tmp` 路径；系统 TMP 仍可能空间不足或被外部锁住，异常终止也可能留目录。本次隔离不是“支持任意外部观察者下 rename”的证明，保留原 watched-root 失败日志。

## 只针对已明确定因的后续验证

- `0db5464` 修正外部图库 fixture：导入后先断言建队被 409 拒绝，再调用真实 `createProductionWorkbenchOperations.lock` 生成 Excel 并锁定，随后才建队及验证版本/采用/删除。单条 external project... **1/1 通过**，18.48 秒，`.local/ui-external-gallery-lock-retest.log`。未篡改 published marker 或放宽 guard。
- 根代理在合入 `f32da9a` 后，以同工作树临时根单独验证两条已证 JSON rename 错误的衍生场景，**2/2 通过**，33.2 秒，`.local/ui-derivation-json-retest.log`；本代理未重复这两条。根同时报告 server imports 与 typecheck 通过。
- 以 `0db54643fd79fb344bf4c464825c224131ebe7a6` 为启动基线，在统一 OS 临时根仅执行 17 个 workspace/supervisor 原失败测试名，**17/17 通过、0 失败，76.105 秒，退出码 0**。包括原先四项项目删除和 Excel 恢复场景，本轮没有异步收尾错误。名单、准确名称过滤及参数保存在 `.local/ui-workspace-failures-retest-manifest.json`，日志 `.local/ui-workspace-failures-retest.log`；本轮独占 OS 临时目录经身份检查后已清理。运行期间根合入了其他已提交成果，未把该定向结果宣称为最终 HEAD 全量通过。
- 其余对应作者已完成的精确窗口、hook 和 facade 验证由根代理汇总，不重复运行原 26 文件。上述补验不会改写最初全量和 26 文件复测的失败结论；Ticket 14 的原生目录选择仍有验收缺口，Ticket 15 整体未标完成。
