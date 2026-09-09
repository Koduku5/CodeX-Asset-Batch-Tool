# 拆分预设错误提示区后的回归合同遗漏

Status: ready-for-agent
Blocked by: none

全量检查 016：2815 项，2810 通过、1 失败、4 跳过。唯一失败为 prompt-preset-state 的 UI 源码检查仍在 drawer 中查找已经完整移入 PresetPersistenceBanner 的按钮文案。上游 hook、drawer 的 props 与下游两个按钮回调均已核对，产品恢复能力没有移除。

GATE: Local Fix / Local Fix Only。只修改该测试，读取新组件，验证 drawer 传入状态及两回调，并验证新组件的恢复/重试按钮绑定及恢复分支。预算 15 行；不删断言、不改变产品逻辑。原文件备份于 rollback/018-preset-banner-contract；红测 evidence/018-preset-banner-red.log。验收为整个 prompt-preset-state 文件通过。
