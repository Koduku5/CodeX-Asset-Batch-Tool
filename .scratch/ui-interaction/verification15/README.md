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
