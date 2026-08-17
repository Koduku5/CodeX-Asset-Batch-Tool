# 剧本拆分到累计资产装填：实际调用链

本文只覆盖：剧本拆分 → 单集候选 → 跨集召回 → 身份与视觉形态分组 → 正式累计资产 → 世界观总览 → 单资产视觉规格装填。

提示词分支分类、Excel、出图队列和图片生成不在本文边界内。

## SDK 唯一出口

所有模型调用最终只经过：

```js
thread.runStreamed(prompt, { outputSchema, signal })
```

实现位于 `src/server/codex-agent/thread-runner.mjs`。线程固定使用只读 sandbox、关闭网络和 Web 搜索、禁止审批，并在原生 Skill 任务中把工作目录固定为软件的 `skills` 目录。SDK 因此从 `skills/.agents/skills/` 原生发现 `$Skill`。模型只允许读取当前任务白名单中的 `SKILL.md` 和 reference；不能读项目文件、写文件或调用外部工具。

应用代码不会读取 `SKILL.md` 后把“Skill 原文”拼进 prompt。每次原生 Skill 调用的 `prompt` 只有一句完整调用意图（使用哪个 `$Skill`、处理下面哪种 JSON、按本次 `output schema` 返回）和一个当前 JSON；Skill 原文及其 reference 由 SDK 原生机制按需读取。

`outputSchema` 是独立 SDK 参数。它只定义字段、类型、枚举、允许编号和结构边界，不承载资产判断规则。

## 阶段调用表

| 阶段 | 固定调度/准备 | 发给 SDK 的 prompt | 原生 Skill 规则源 | SDK 当前数据 | 固定校验/写盘 |
|---|---|---|---|---|---|
| 1. 剧本拆分 | `engine/scripts/pipeline/extract_screenplay.py` | 不调用 SDK | 无 | 无 | 原子写入 `单集原文/第NNN集.json`、阅读进度及初始累计文件 |
| 2. 单集候选 | `src/server/codex-agent/screenplay-analysis-action.mjs` | `episode-candidate-prompt.mjs` | `ka-episode-asset-analysis/SKILL.md` + 4 个类别 reference | “使用 `$ka-episode-asset-analysis` 分析下面这一个单集 JSON，并按本次调用提供的 output schema 返回结果” + 当前单集 JSON | `write_episode_candidates.py` 校验并写候选检查点 |
| 3. 跨集身份召回 | `prepare_semantic_bridge.py` + `screenplay-analysis-action.mjs` | `semantic-bridge-prompt.mjs` | `ka-cross-episode-identity-recall/SKILL.md` + 当前包涉及的类别 reference + `alias-claims.md` | “使用 `$ka-cross-episode-identity-recall` 分析下面这一个跨集身份线索 JSON，并按本次调用提供的 output schema 返回结果” + 当前 bridge JSON | `write_semantic_bridge_decision.py` 校验并写召回回执 |
| 4. 身份与视觉形态分组 | `prepare_asset_coreference.py` + `screenplay-analysis-action.mjs` | `coreference-resolution-prompt.mjs` | `ka-asset-identity-visual-resolution/SKILL.md` + 当前案件类别 reference | “使用 `$ka-asset-identity-visual-resolution` 解析下面这一个资产身份与视觉形态判定 JSON，并按本次调用提供的 output schema 返回结果” + 当前 case JSON | `write_coreference_decision.py` 校验并写首轮回执 |
| 5. 有界残余轮 | `prepare_residual_cases.py` + `screenplay-analysis-action.mjs` | 与阶段 4 相同 | 与阶段 4 相同 | 与阶段 4 完全相同的调用意图 + 当前 residual case JSON | `write_residual_coreference_decision.py`；最多这一轮 |
| 6. 正式累计发布 | `finalize_asset_coreference.py` | 不调用 SDK | 无 | 无 | 分配正式 `entityId`/`assetId`，发布逐集投影、五类累计记录、待确认记录、别名/出场账本和世界观事实 |
| 7. 世界观总览 | `page_world_records.py` + `codex-agent-worker.mjs` | `world-overview-prompt.mjs` | `ka-world-overview-synthesis/SKILL.md` | “使用 `$ka-world-overview-synthesis` 处理下面这一个世界观总览任务 JSON，并按本次调用提供的 output schema 返回结果” + 当前任务 JSON | `finalize_world_overview.py` 做正式质量校验并提交；拒绝时只允许一次同 Skill 修订 |
| 8. 待确认资产人工裁决 | `pending-asset-service.mjs` + `resolve_pending_asset.py` | 不调用 SDK | 无 | 人工提交的独立、合并、新形态或排除决定 | 固定脚本校验来源、世界观和决定集版本，最终事务更新累计记录、逐集投影、别名/出场账本和待确认记录 |
| 9. 单资产视觉规格装填 | `asset_visual_specs.py` + `codex-agent-worker.mjs` | `complete-asset-visual-specs.mjs` | `ka-asset-visual-specs/SKILL.md` + 当前资产类别 reference | “使用 `$ka-asset-visual-specs` 为下面这一个正式资产 JSON 生成视觉规格，并按本次调用提供的 output schema 返回结果” + 当前正式资产 JSON | 每项先暂存；全部完成且输入指纹未变时，事务写回累计记录的 `productionNotes` 和 `inferenceBasis` |

## 五个 prompt 序列化器的边界

这五个文件不保存业务规则，只把一句完整的 `$Skill` 调用意图和当前 JSON 组合成字符串：

- `src/server/codex-agent/episode-candidate-prompt.mjs`
- `src/server/codex-agent/semantic-bridge-prompt.mjs`
- `src/server/codex-agent/coreference-resolution-prompt.mjs`
- `src/server/codex-agent/world-overview-prompt.mjs`
- `src/server/codex-agent/complete-asset-visual-specs.mjs`

候选校验失败后的第二次尝试重发完全相同的 `$Skill 调用意图 + 当前单集 JSON`，不再拼接第二份规则或临时重试提示。

## `screenplay-analysis-action.mjs` 中的中文是什么

该文件是固定编排器，不是总 prompt。文件里的中文只有以下用途：

- 用户可见进度；
- 输入、schema 或固定脚本回执失败时的错误消息；
- 为原生 Skill 只读门禁提供任务标签。

真正传入 SDK 的文本只能来自上表五个 prompt 序列化器；编排器里的进度和错误文字不会自动拼进 prompt。

## 单一规则源

- 模型如何判断：只在对应原生 Skill 及其 references。
- SDK 输出长什么样：只在 `src/server/codex-agent/contracts.mjs` 的结构 schema。
- SDK 输出是否可接受：在 `coreference-result-validation.mjs` 和 Python 固定脚本中执行确定性校验。
- 文件如何写：只由固定 Python 脚本完成，模型没有写权限。
- Skill 集合、主文件哈希、metadata 和 references 的任务期完整性：由 `software-skill-integrity.mjs` 和 `skills/registry.json` 绑定。

结构 schema 和确定性校验会重复约束“字段必须存在、编号必须来自输入、分组必须完整”等可机器验证的不变量；它们不是第二份模型判断说明。

五个模型 Skill 的原文和 references 只保留语义任务规则，不再向模型解释“固定脚本”“流水线文件”“项目文件”或安全边界；这些执行边界全部由宿主代码强制。

## 已禁止的旧入口

以下旧式混合 prompt 文件不再存在，也不应重新引入：

- `src/server/codex-agent/analyze-screenplay.mjs`
- `src/server/codex-agent/common-prompt.mjs`
- `src/server/codex-agent/legacy-screenplay-analysis-action.mjs`
- `src/server/codex-agent/legacy-screenplay-analysis-prompt.mjs`
- `skills/.agents/skills/ka-script-pipeline/SKILL.md`

不完整的旧分析协议会在启动 SDK 前失败；已完成旧项目只保持只读兼容，不会再次发送旧 prompt。

过时的 `artifacts/split-to-fill-current/` 源码快照及同名 ZIP 也已删除，并由回归测试禁止重新出现。需要核对流程时直接查看本文列出的实时源文件，不再复制一套会过期的源码树。
