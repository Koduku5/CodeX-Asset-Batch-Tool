# 独立剧情任务验证记录

日期：2026-09-08。

本文件保留第一轮实施验证的历史记录。后续深查发现并修复了规模边界与恢复缺陷，当前结论以 [深查记录](deep-review.md) 为准；未完成旧任务续跑的兼容也已按用户开发阶段要求撤回。

## 已实现范围

- 新单集采用五类资产加一个剧情任务，六者在原单集 session 内并发；沿用原跨集并发限制。
- v8 资产答卷分别保存逐次出场事实与关键证据，不再承担剧情事件字段。独立剧情答卷不读取同时运行的资产答卷索引。
- 原文逐字定位验证覆盖事件及参与指称；消解输入包含相关剧情证据，名称与位置命中只提供待判断候选。
- 全季重要性输入保留独立事件、未绑定参与者和未提名的后果。没有重写全季评估的分页与调度，也没有声称解决所有模型漏提。
- 旧 journal 和成功答卷继续原协议；新版剧情失败不能发布整集成功，未知结果按原 exact turn 对账。
- 旧工作区已修改共享提示词时，只补缺失的新增剧情提示文件，不覆盖现有自定义内容，也不伪造整目录来源记录。

## 本地确定性验证

下列测试使用可控 Agent 答卷与临时项目，验证真实程序的协议和读写路径，不调用外部模型：

| 检查 | 结果 | 主要范围 |
| --- | --- | --- |
| `episode-narrative-extraction` + `narrative-importance` | 22 项通过 | 六任务并行、重复出场独立保存、原文验证、未知结果恢复、剧情失败阻断、跨集揭晓与无参与者后果 |
| `actor-classification`、`series-asset-pipeline`、`screenplay-public-e2e`、`screenplay-world-overview`、`screenplay-candidate-contract`、`screenplay-codex-turn-ports` | 89 项通过 | 演员分类、跨季身份、公开 API 到 Excel、世界观与旧协议、SDK 边界 |
| `production-workbench-service` | 5 项通过 | 工作台核对重复出场、重要性依据、复用来源和正式内容权威 |
| supervisor 定向用例 | 4 项通过 | 原管线暂停排空、取消、持久 DAG 重建、死 admission 后 exact-turn 恢复 |
| software-workspace 的 shared assets / shared-assets 用例 | 7 项通过 | 新提示词补入、保留用户修改、旧共享资源升级与恢复 |
| 加强提示词断言后的 `screenplay-public-e2e` 重跑 | 1 项通过（包含于上述 89 项，不重复计数） | 3 集恰好 18 个任务，剧情不被附加旧混合职责，随后完成 Excel |
| `npm run typecheck` | 通过 | TypeScript 类型检查 |
| `npm run check:server` | 通过 | 644 个 Node 模块语法及服务端导入 |
| `git diff --check` | 通过 | 补丁格式 |

提示词检查曾发现独立剧情任务被附加旧版“引用本次 entities 的 entityIndex”说明，已修正并加入公共管线断言。新增共享提示词升级用例也验证了重启后实际补入文件，而非复用已初始化对象。

## 真实模型短样本

工具 `tools/evaluate-narrative-importance.mjs` 增加 `--split --extract-only`，以仓库虚构样本 `tests/fixtures/narrative-acceptance.txt` 运行道具及剧情两路并行的短提取，保存原始答卷、调用耗时与用量。这是缩小范围的提取冒烟验证，不等于六类完整生产或全季 A/B。

本次普通执行在 SDK 子进程启动处出现 EPERM；申请执行后，自动审批以“尚未明确授权把具体剧本发送到外部模型服务”为由拒绝。未取得模型结果，未绕过审批。因此没有实际 AI 准确率、召回率或速度结论；需要用户明确授权上述具体样本的模型发送后再运行。
