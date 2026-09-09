# 11: 接通后续处理速度和统一失败处置

Status: done

Parent: [正式规格](../../three-episode-user-review/spec.md)

**What to build:** 已有制作说明进入实际路由判断、提示词写作和图片生成时，处理速度控制前两者各自的任务并发，图片生成受出图窗口控制。路由和提示词装填保留既有 SDK、固定字段合同与自动重试机制，不纳入本轮分析阶段的失败机制改造。

**Blocked by:** 02，按处理速度并发提取，并正确重试与取消。调度验证可使用已有有效制作说明，不由 10 的内容修复阻塞。

**规格用户故事:** 13–19、50。

- [x] 路由判断和提示词写作各自的真实并发上限读取处理速度 N，设置经过持久化与执行传递后仍有效，不误取出图窗口或其他默认值。
- [x] 图片生成并发受出图窗口控制，与处理速度分别验证；不新增或重新限定出图窗口范围。
- [x] 路由与提示词任务沿用原有 SDK 执行、固定字段合同和字段装填逻辑；图片生成沿用现有 App Server 执行，成功结果进入对应实际下游消费路径。
- [x] 路由和提示词装填保留原有自动重试、失败结果、缓存复用和取消行为；本条不把分析阶段的五次重试与 App Server 对账机制扩展到这两步。
- [x] 不扩大世界观或制作说明的并发范围，不改图像能力、图库及冻结批次的既有含义。
- [x] 通过真实 APP 的有效资产任务核对设置、执行重叠和实际下游输入；故障注入仅证明精确重试与恢复行为，不能代替模型效果验收。

## Comments

2026-09-10 用户纠正范围：路由／提示词迁移到 App Server，以及对其原有自动重试的更改均属越界。本条覆盖下方旧实施记录；撤回这两部分更改，只保留先前明确要求的处理速度 N 接入。056 四图记录属于已撤回的 App Server 路由版本，不再作为 SDK 路径验收证据。

2026-09-10 SDK 复核：原 `sdk-attempt.mjs`、`sdk-runner.mjs`、固定字段 `model-output.mjs` 与服务接线已恢复。处理速度 N 仅控制 SDK runner 的待处理页面并发；原有独立自动重试保持不变。使用 `.scratch/prompt-fill-sdk/verify-sdk.mjs` 配独立临时目录运行，结构化输出、参考图后装填、取消收尾三项均通过；相关 80 项分类／服务回归和类型检查也通过。详细记录见 [SDK 复核](../sdk-restored-verification.md)。真实模型与用户项目 APP 数据未被此验证调用。

2026-09-10：056 实际 APP 已以处理速度 2、出图窗口 1 完成路由／提示词及四图生成，冻结内容和最终图片请求采用同一份制作说明，图片已进入图库。尚待汇总各实际请求区间，确认并发重叠及失败 UI，不提前标 done。

恢复核对新增三个修复：等待队列被同伴失败挡住时不算作失败模型调用；屏障向等待者传播专用本地阻止错误，禁止把同伴的未知 thread/turn 绑定给未派发资产；中断后用户明确继续，已耗尽的制作说明也获得五次额度，原世界观请求仍先恢复。真实 draft-runner/service 的模拟端口回归及工作台编辑恢复共 7 项通过；未知回执串用问题经独立复核确认闭合。这些是恢复合同检查，不冒充真实网络故障或模型效果验收。

2026-09-10 收口：源码已恢复到原 SDK 路由／提示词入口。`src/server/prompt-branch-classification/sdk-runner.mjs` 从持久化 `analysisConcurrency` 读取页面任务并发，仍使用固定输出 schema、原字段装填和首次失败后的单次自动重试；`src/server/server-services.mjs` 的服务接线明确使用 SDK。`tests/prompt-branch-sdk-runner.test.mjs` 覆盖 N=1/2/3 的并发上限和重试不变，`tests/codex-runtime-config*.test.mjs` 覆盖持久化与 1–12 边界，相关分类／服务回归已通过。`tests/codex-imagegen-handoff.test.mjs` 以分析速度 12、出图窗口 2 验证出图池只读取 `builtinConcurrency`；图片生成的 App Server 下游与冻结队列回执由既有图像测试和 056 实际四图记录核对。世界观、制作说明和冻结批次未扩大并发或改变语义。

本条的真实 APP 证据分为两部分：`artifacts/full-chain-window-qa/052-approved-spec/timed-five-report.md` 记录了有效项目的处理速度、阶段重叠、下游输入和请求计量；`artifacts/full-chain-window-qa/052-approved-spec/concept-consumption-audit.json` 与 `concept-builtin-generation-run-status.json` 记录制作说明进入冻结请求和四图图库。需要明确，056 的历史路由／提示词实跑发生在已经撤回的 App Server 版本，因此它只证明当时的下游图像消费，不作为当前 SDK 路径的模型验收；当前 SDK 路径的真实调用证据见 `.scratch/prompt-fill-sdk/verify-sdk.mjs` 及 [SDK 复核](../sdk-restored-verification.md)。模拟故障检查只覆盖精确重试、缓存、取消和恢复合同，不冒充网络故障或模型效果。

2026-09-09：用户调用 implement，按已提出的 12 项拆分发布并进入实施。共同约束和最终需求以正式规格为准；本状态不代表实施或验收完成。
