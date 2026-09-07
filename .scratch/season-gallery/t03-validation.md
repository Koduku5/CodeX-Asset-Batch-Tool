# 任务 03 验证记录

> 2026-09-07 最新补记：用户确认资产名称“小明（校服）”已包含主体与造型，普通外部表维持资产 ID、资产名称、制作说明三项合同。原 T04 旧表识别流程已撤销，名称解析修正已纳入 T03 原导入链路，最新完整 Node 为 2662 项、2658 通过、0 失败、4 原有跳过，Python 329 项通过。见 [名称导入合同验证](t04-name-contract-validation.md) 与 [阶段交付记录](staged-delivery.md)。下方“主体未提交／待确认”是此前状态。

日期：2026-09-07。最新状态：任务 03 及此前留下的临时锁竞争均已修复并完成验证。最新完整 Node、Python 回归均为 0 失败，类型/语法检查、构建及双轴审查通过。下方旧运行中的 1 项失败只保留为历史事实，已由本次修复关闭。

提交补记：用户随后授权“提交一波”，已在 `main` 创建 `81f4a338c83c1dbcda1153afaec0b81de9bb132a`（`fix(runtime): tolerate released locks during output path validation`），仅包含 `image-validation.mjs` 和新建的 `output-path-validation.test.mjs`，共 2 文件、+81/-1。提交前另用 HEAD 的依赖及静态资源构建隔离验证目录，叠加这两个文件，4 项测试全部通过，确认该提交不依赖其他工作区改动。任务 03 主体依赖未提交的前置任务和已有未跟踪模块，尚未暂存或提交；已向用户单独询问是否允许纳入任务 01、02 及必要依赖。下方“不暂存、不提交”描述的是此前实施阶段的约束；范围补丁仍相对于原始 t03-baseline，包含现已独立提交的锁修复。

范围：[任务 03](issues/03-import-explicit-entity-forms.md)。固定点为本票开始前的未提交工作区 `t03-baseline/`；[范围清单](t03-scope.json) 与 [补丁](t03.patch) 包含此次追补后共 28 个源文件/测试文件，新增 1071 行、删除 52 行。保留任务 01、02 及其他既有改动，不暂存、不提交，不将已有未跟踪源码整份纳入本票。

## 修复后的最终验证

| 检查 | 最终结果 | 证据 |
| --- | --- | --- |
| 完整 Node | 2659 项：2655 通过、0 失败、4 个原有跳过，约 17 分 55 秒 | [完整日志](t03-lock-fix-node-full.log) |
| 完整 Python | 131 + 198 = 329 项通过，0 失败 | [完整日志](t03-lock-fix-python-full.log) |
| 定向回归 | 59 项：58 通过、0 失败、1 个原有 POSIX 平台跳过 | [日志](t03-lock-fix-targeted.log) |
| 类型检查 | 通过 | [日志](t03-lock-fix-typecheck.log) |
| Node 模块语法 | 610 个模块通过 | [日志](t03-lock-fix-syntax.log) |
| 构建 | 通过，保留既有大文件块提示 | [日志](t03-lock-fix-build.log) |
| Standards / Spec | 各 0 项发现 | [独立审查](t03-lock-fix-review.md) |

完整 Node 与 Python 的[退出码](t03-lock-fix-exits.json)均为 0；[源码摘要](t03-lock-fix-final-hashes.json)在运行前后相同。前一轮任务 03 的 26 份源码与测试摘要也保持不变，本次追补仅修改路径校验并新增回归测试。没有提高阈值、增加跳过项或削弱路径检查来绕过失败。

此前验证原文保存在 [续作前记录](t03-validation-before-resume.md)。旧完整 Python、UI、构建及审查结果均不作为本次通过依据。此前中止的 `t03-full-node.log` 与本轮修复中途停止的 `t03-resume-node-full.log` 都不是通过记录。

## 本票实现

- 解析独立保存 identityRows，保留明确主体、造型、原表头、原行、公式、表名和行号；注册保存文件名、SHA-256 与时间。正式资产字段合同保持不变。
- 同一明确主体按类别与确定性文本规范化分组，造型分别建立稳定身份，不做模糊名称合并。缺列、重复造型及来源身份矛盾明确待确认。
- 正式资产、注册来源、导入身份账本进入同一恢复事务，写前核对版本。重启及尚未出图的合法替换导入保持实体、造型、首次绑定与创作来源；重导更新当前说明。
- 工作台“主体与造型”直接展示上游基础形态及理由，保留“校服形态”等实际名称，主动展开后才显示修正控件；保存有空闲协调及 revision 校验。
- 图库通过同一导入账本读取稳定造型，未出图也可查询，不为同一导入造型再写自由造型目录。旧图片登记及版本链沿用原身份。
- 普通内部项目也执行语义默认判断，沿用既有阶段及结构化回执校验，发布 asset-identity-usage.json；跨季路线沿用 series-usage.json。制表携带主体、造型、默认标记、主体标识及依据，提交前核对来源快照。

普通内部身份接入完整图库由任务 05 验收；本票没有实施任务 04 的旧资料 Agent 归组、任务 05 的完整图库展示，或任务 06、07 的图片/新造型衍生。

## 本次续作修正

1. 人工审核改变内部实体或视觉划分后，普通发布原来可能携带旧实体默认判断或因新造型 ID 无映射而失败。公开发布入口红灯分别复现两种结果；现普通路线也按已审核分组协调默认映射，变动项标记“基础形态待确认”，未变分组保留判断。原 Agent 输入与回执保持不变。
2. 替换导入仅改变主体标识时，现比较并持久保留已确认来源 ID，兼容从旧账本已确认行补回。矛盾替换、重复导入均保持待确认；恢复原来源后恢复合法归属。
3. 导出待确认同名主体时保留原 subjectSourceId，真实 Excel 再导入后仍显示冲突，不会因来源列被清空而误合并。
4. 普通与跨季两条实际 Excel 导出/导入分别验证校服默认、理由、主体关系和制表期间来源变化拒绝。

测试沿用已约定公开边界：正式发布、外部注册应用服务、真实 XLSX 导出/导入、图库应用服务与工作台路由/UI。没有新增私有实现测试边界或重新开展需求访谈。

## 临时锁修复前的任务 03 验证（历史）

| 检查 | 结果 | 证据 |
| --- | --- | --- |
| 普通审核边界 TDD | 实体合并默认未失效、造型合并发布报错均先复现 | [红灯](t03-resume-review-red.log) |
| Python 定向 | 28 项通过 | [日志](t03-resume-python-targeted.log) |
| 替换来源冲突 TDD | 预期 2 行待确认、实际 0 行；修复后通过 | [红灯](t03-source-conflict-red.log)、[绿灯](t03-source-conflict-green.log) |
| 来源冲突真实 XLSX TDD | 预期无已确认分组、实际错误合并为 1 组；修复后通过 | [红灯](t03-conflict-roundtrip-red.log)、最终定向日志 |
| 最终 Node 定向 | 43 项通过，0 失败/跳过 | [日志](t03-resume-node-targeted-final.log) |
| 最新完整 Python 独立轮 | 131 + 198 = 329 项通过 | [日志](t03-resume-python-full.log) |
| 类型检查 | 通过 | [日志](t03-resume-typecheck.log) |
| Node 模块语法 | 610 个模块通过 | [日志](t03-resume-syntax.log) |
| Python 编译检查 | 通过 | [日志](t03-resume-python-syntax.log) |
| 最终构建 | 通过；保留既有 500 kB 大块提示 | [日志](t03-resume-build.log) |
| 最新真实浏览器 UI | 通过，0 页面脚本错误 | [日志](t03-resume-ui.log) |
| 修复后最终完整 Node | 2655 项：2650 通过、1 失败、4 跳过，约 18 分 18 秒 | [日志](t03-resume-full-final.log) |
| Standards / Spec 最终复审 | 各 0 项剩余发现 | [双轴审查](t03-resume-review.md) |

真实事务测试包含第 0、1、2 个目标写入后的进程退出恢复、主动提交异常的三文件逐字节回滚、过期选择及其他实体选择拒绝。最新定向全部覆盖上述场景。

## 最新 UI 证据

全新隔离临时项目，4199 端口 Vite 编译真实工作台组件/CSS，实际身份路由与注册服务，无头 Edge；未操作用户项目或调用图片提供商。

- 初始资料确认为 column 来源的“校服形态”，打开后无 radio 选择步骤，展示上游依据。
- 主动修正后的点击、Space、方向键保存；重开保持，Escape 关闭并返回触发按钮焦点。
- 读取与保存各模拟一次 HTTP 409，错误可见，重新读取恢复服务端权威状态。
- 390px 窄屏、深色、减少动态效果；1280px 桌面 200% 字号纵向滚动，无横向溢出。已查看最新截图核对。

截图：[初始上游判断](t03-ui-upstream-default.png)、[桌面](t03-ui-desktop.png)、[窄屏深色](t03-ui-mobile-dark.png)、[200% 字号](t03-ui-zoom.png)。脚本需启动全新 t03-ui-server.mjs 夹具后运行 t03-ui-check.mjs，避免沿用上次人工修正结果。

## 环境与审查说明

Python TemporaryDirectory 在沙箱内出现 WinError 5，即使指定仓库临时目录也相同；使用仓库 python.ps1 包装器并通过执行权限审查后运行。Node 子进程、Windows 文件操作和浏览器检查同样在隔离目录执行。环境访问失败不记作产品红灯。

Standards 独立初审及最终复审均无发现。Spec 初审 2 项来源身份问题已按红/绿回归修复，最终复审无剩余；普通内部完整图库及后续衍生未扩入本票。最终套件运行期间本票源代码摘要保存在 t03-final-code-hashes.json，结束后核对，防止以旧代码验证冒充最新通过。

## 旧完整回归失败的归属（已在下述追补中修复）

最终 `npm test` 因 Node 的 1 项失败退出 1，因此同一命令没有继续 Python；上表独立完整 Python 329 项通过的日志覆盖本次最终 Python 源码，不将未执行阶段算作同一命令通过。

失败场景为 `prompt_redraw: legacy recovery, formal main=true`。错误发生在 `tests/gallery-external-revision-chain.test.mjs:58` 读取返修队列时，经 `ensureImageRevisionCache` 调用 `assertSafeOutputPath`，对临时 `.queue.lock` 执行 realpath 抛 ENOENT；此时尚未执行本票修改的 listStyles 导入身份适配。

- 该测试、queue-store.mjs、paths.mjs、image-validation.mjs 均与任务 03 前快照字节相同，见 [范围对照](t03-unrelated-failure-scope.json)。
- 同一场景单独复查通过，见 [单项日志](t03-external-revision-recheck.log)；保留原顺序的整文件 9 项全部通过，见 [文件复查](t03-external-revision-file-recheck.log)。
- [隔离诊断脚本](t03-lock-disappearance-repro.mjs) 在真实文件系统固定“lstat 后、realpath 前释放临时锁”的时序，对任务前快照和当前函数分别重现同样 ENOENT；两版对稳定锁和原本不存在的锁都正常，见 [对照结果](t03-lock-disappearance-repro.log)。诊断脚本只在自身进程和临时目录注入时序，没有修改产品代码。

当时确认该失败属于本票前已存在的路径检查竞争，但仅记录而没有修复。用户随后明确要求修复；当前该问题已经关闭，最终结果见本文件顶部，不再将此作为未修复项保留。

## 上一轮范围与状态（追补前）

上一轮为 26 个源文件/测试文件，990 行新增、51 行删除。该轮回归前后代码摘要一致，索引无暂存内容。任务 03 已标记 done，任务 01、02 及其他既有改动保留，未暂存、未提交、未实施后续票。

## 用户要求继续修复后的结果

用户明确要求修复遗留失败，不以它早于本票为停止理由。本次追补范围见 [修复计划](t03-lock-fix-plan.md)，补丁见 [路径检查修复](t03-lock-fix.patch)。

- `assertSafeOutputPath` 在 realpath 阶段发生 ENOENT 时沿用 lstat 的缺失目标策略；允许缺失的临时锁在两次观察间释放后，队列读取保持成功。
- 必须存在的最终目标仍拒绝缺失，EACCES 等非 ENOENT 错误继续传播，符号链接和解析越界校验保持。
- 新增公开返修队列入口确定性红灯，修复后变绿；另外验证 required target、权限错误、父目录换成根外 junction 三项负向边界。
- 最新定向为 59 项：58 通过、0 失败、1 个既有 POSIX 平台跳过，包含原失败的整份返修链文件。证据：[红灯](t03-lock-fix-red.log)、[绿灯](t03-lock-fix-green.log)、[定向回归](t03-lock-fix-targeted.log)、[原诊断前后对比](t03-lock-fix-original-repro.log)。
- 类型检查、610 个 Node 模块语法检查、构建通过；构建仍有既有大文件块提示。日志分别为 t03-lock-fix-typecheck.log、t03-lock-fix-syntax.log、t03-lock-fix-build.log。
- Standards 与 Spec 独立审查各 0 项发现。完整 Node 与 Python 回归现已全部通过，日志为 t03-lock-fix-node-full.log 与 t03-lock-fix-python-full.log；本轮使用 TAP 输出，测试文件集合及默认并发保持仓库运行器配置。

最终未暂存、未提交，源代码摘要保存在 t03-lock-fix-final-hashes.json，运行前后核对一致。本次留下的完整回归失败已修复，没有剩余失败项。
