# 当前发行与真实 APP 验收记录

记录日期：2026-09-10。本文只记录当前源码和已保存的真实 APP 证据，历史运行若加载的是旧源码会明确标注，不能被当作当前入口的效果证明。

## 结论和边界

当前实现已经完成 12 张修复票要求的源码改造、规则收敛、接口迁移和回归修复。路由判断／提示词装填保持原 SDK、固定字段和原有一次自动重试；候选分析、身份消解、重要性和恢复机制使用本轮批准的架构；图片生成仍使用 App Server。发行包必须在提交后重新构建并用发布脚本核对清单。

本记录采用两类证据：

1. 当前源码路径的合同、持久化、并发边界、取消／恢复和模块入口检查；其中 SDK 路径用独立临时 `CODEX_HOME` 做过三次真实 SDK 调用，避免把旧 App Server 路由结果冒充当前 SDK 结果。
2. 已保存的原三集／五集隔离 APP 实跑，覆盖候选、消解、重要性、工作台证据、制作说明和图片下游。五集实跑的路由／提示词阶段属于后来撤回的 App Server 版本，因此只作为下游冻结／图片消费和历史结果证据；当前 SDK 入口的行为以第一类证据为准。

## 当前资料流和入口

| 环节 | 当前有效规则／入口 | 可追溯输出 |
| --- | --- | --- |
| 候选提取 | `engine/assets/剧本资产分析/单集主会话.md`、`候选提取/people.md`、`scene_props.md`、`creatures.md`、`剧情事件.md` | 每集父会话、四组原生子任务、候选和原文引用 |
| 跨集覆盖和消解 | `关联覆盖.md`、`实体视觉归并.md` | 覆盖账、比较请求、实体／视觉归并、别称、关系和证据定位 |
| 重要性 | `剧情重要性.md` | 全部待评视觉、完整剧情依据、等级／理由／引用 |
| 世界观和制作说明 | `世界观.md`、`制作说明.md` | 简短题材和基于 `scriptSetting`／人物事实的紧凑概念设计 |
| 路由和提示词 | `src/server/prompt-branch-classification/sdk-runner.mjs` → 原 SDK service | 固定字段队列、缓存、原有自动重试和取消 |
| 图片生成 | 当前冻结队列 → App Server ImageGen lane | 正式 builtin request、生成回执和图库结果 |

实际 APP 会把源码模板同步到 `workspace/shared-assets/剧本资产分析/`；运行时由 `agent-prompt-resource.mjs` 读取这份有效共享规则。规则哈希在启动与结束清单中保持一致，编辑 MD 不需要改 JS 硬编码。步骤、缓存目录和 UI 阶段说明见 [剧本资产分析运行说明](../../docs/screenplay-analysis-runtime.md)。

## 当前源码和回归证据

- `tests/pipeline-prompt-boundaries.test.mjs`、`tests/packaging.test.mjs` 和 `packaging/build-release.ps1` 共同保证被删除的旧引擎、旧 executable skill、旧 pending-asset／imagegen-orchestrator 路径不会重新成为入口或发行内容；当前规则目录只有 10 份有效 Markdown。
- `tests/prompt-branch-sdk-runner.test.mjs` 验证保存的 `analysisConcurrency` 为 1、2、3 时 SDK 页面任务峰值分别相等，并验证固定 schema、参考图装填、取消和首次失败后的独立重试。
- `tests/codex-runtime-config.test.mjs`、`tests/codex-runtime-config-adapter.test.mjs` 验证配置持久化、`gpt-6-astra / low` 和处理速度 1–12 边界；`server-services.mjs` 使用 `createPromptBranchSdkRunner`，没有 App Server 分类执行器。
- `tests/codex-imagegen-handoff.test.mjs` 以 `analysisConcurrency: 12`、`builtinConcurrency: 2` 验证出图池只读取出图窗口，处理速度不会污染图片并发。
- 本轮修改后的身份、消解恢复、调度屏障、系列管线和公开服务定向套件已通过：`actor-classification` 12/12、`merge-retry-request` 4/4、`screenplay-matching-recovery` 3/3、`series-asset-pipeline` 10/10，以及 supervisor 中失败释放／篡改 fence 2/2；`npm run typecheck`、`npm run check:server`、`git diff --check` 通过。完整 Node 初跑是在最后八个 fixture 修复前执行的 2700 项（2688 通过、8 失败、4 跳过）；八个失败文件的定向修复套件已经全部通过，完整套件需要在最终提交后重新执行或明确标注为未重复跑。
- `.scratch/prompt-fill-sdk/verify-sdk.mjs` 在隔离运行目录实际调用 SDK 三次：结构化分支／固定槽位、参考图先分析后装填、取消并清理；结果见 [SDK 复核](sdk-restored-verification.md)。这三次调用没有读取或改写用户项目。

## 已保存的真实 APP 证据

### 原三集

`artifacts/full-chain-window-qa/052-approved-spec/original-three-live-evidence.json`、`original-three-input-audit.json`、`low-architecture-three-*.json/png` 来自隔离 APP 项目 `053-low-50d7c1839dd8`。证据覆盖：导入原三集材料、处理速度 `6`、提取候选、消解到重要性、失败后按原请求恢复、CURRENT BATCH 的“正在提取／正在消解／评估重要性中”状态，以及未把女仆咖啡厅的门当作独立道具、保留林通候选。取消样例 `cancel-052-0a5e93f18d10.json` 证明一次取消后已派发父子会话收束、后续集未越过失败屏障。该批次未写入用户的正式资产。

### 原五集

`artifacts/full-chain-window-qa/052-approved-spec/timed-five-report.md` 和 `timed-five-completion.json` 记录了原 `文娱5集测试.docx`（SHA-256 `4692e6d6838df64f796c67aa44084ebd5ac698b155ebd8c0bf401c1cb5bb59fe`）的 APP 分析：

| 阶段 | 墙钟耗时 | 结果 |
| --- | ---: | --- |
| 候选提取及父会话复核 | 6:55.764 | 5 个单集父会话、每集 4 个原生子任务 |
| 身份与视觉消解 | 7:20.938 | 91 个候选归并为 63 个视觉资产；林烟雨五集一份默认视觉 |
| 重要性评估 | 4:20.152 | 一次全量请求完成 63 项 |
| 合计 | **18:36.854** | gpt-6-astra / low，处理速度 6 |

运行清单 `timed-five-launch-manifest.json` 与完成清单的 10 份规则哈希全部一致；累计 41 个独立会话、输入 4,780,685（缓存 3,912,192）、输出 117,926。父会话有 74 次短 `wait_agent` 唤醒，报告已把它作为残余资源开销单独列出，不能把这次成绩宣称为长剧集规模已解决。

五集证据还包括：`status-055-47f506f000a4.json`（没有“咖啡厅的门”、保留林烟雨跨集候选）、`evidence-lintong-ui.json/png`、`evidence-five-suyu-ui.json/png`、`evidence-five-linyanyu-ui.json/png`、`evidence-concept-alias-final-ui.json/png`。它们分别核对林通原文、苏宇身份／设定与视觉分离、林烟雨重复视觉和“烟雨老师”别称定位。工作台来源显示可直接点击别称定位原文，不要求用户手工翻页。

### 制作说明和图片下游

`concept-consumption-audit.json` 核对正式资产、冻结队列、路由输入和 builtin request 使用同一份苏宇制作说明；`concept-builtin-generation-run-status.json` 记录项目 056 的 4 项任务全部完成并进入图库。`evidence-concept-suyu-completed-ui.json/png` 和 `evidence-concept-alias-final-ui.json/png` 记录概念设计、别称和最终状态。这里的 056 路由／提示词请求运行于已撤回的 App Server 版本，不能替代当前 SDK 的路由／提示词证明；它只保留图片下游和冻结输入的历史可追溯性。

## 本次收口结果

- 已在包含本记录的最终干净提交上构建发行包 `artifacts/release/KA-Asset-Batch-2.0.0-final-20260910-r3`；manifest 的 source revision 与该提交完全一致。
- `packaging/verify-release.ps1` 的 `Assert-ReleasePayload -ExpectedVersion 2.0.0 -SourceRoot . -RequireCleanSourceMatch` 已通过：manifest 15,290 条、payload 15,291 文件、manifest 字节 1,266,897,923、payload 字节 1,269,985,778；source `dirty=false` 且 revision 与当前源码一致。
- 发行包中的 Node／Python runtime、生产依赖、共享 Markdown 和 sidecar 入口均由构建脚本生成；旧 executable engine／Skill 目录仍通过发行边界检查排除。
- 修复后可收敛定向回归为 29/29（身份／消解恢复／系列管线）、64/64（SDK／配置／图像窗口／服务恢复），发行边界 12/12；`npm run typecheck`、`npm run check:server` 和 `git diff --check` 通过。完整 Node 初跑发生在最后八个 fixture 修复前，为 2,700 项中 2,688 通过、8 失败、4 跳过；这 8 个失败文件已逐个定向复跑通过，未把旧初跑结果冒充当前完整套件绿灯。
- 最终源码和发行包都没有重新执行整轮真实三集／五集模型分析；真实 APP 结果采用上文保存的隔离运行，当前 SDK 则用隔离 `CODEX_HOME` 做了三次真实 SDK 调用。这个证据边界保持不变：历史 056 的路由／提示词实跑属于撤回的 App Server 版本，只证明冻结和图片下游，不能证明当前 SDK 模型效果。
