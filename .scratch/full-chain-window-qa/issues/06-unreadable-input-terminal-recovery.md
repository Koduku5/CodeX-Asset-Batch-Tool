# 已结束失败任务的恢复不应依赖新版正式资产解析

Status: ready-for-agent
Blocked by: none

实窗旧项目 root identity 与全局预约相同，journal 为 image_started；真正 rehydrateClaim 在 openContext 读取 v1 正式资产文件时抛 FORMAL_ASSETS_INVALID，当前合同已升 v2。因此 RecoveryPort 得到空集合并反复声称自动恢复。只读链路脚本 artifacts/full-chain-window-qa/read-old-recovery.mjs 可重复此失败。

GATE: Local Fix / Local Fix Only。仅针对 reservation 的本地 claim 恢复遇到 FORMAL_ASSETS_INVALID；使用原 journal、不可变 receipt 和官方 exact thread/turn/item 证明调用已 failed 且 savedPath null，才能构造仅供恢复结算的上下文。后续现有身份核验、隔离结算和记录均保留。不能拿此路径生成新任务，不能放松资产格式校验，不能对活跃或成功图片调用套用该退路。预算 3 文件、100 行，沿用 coordinator 与 thread-read 辅助模块及真实 scheduler 回归。回滚快照 005-unreadable-input-recovery；先红测再修改，再实窗验证。

尚需单独处理：已释放但原项目不在当前工作区的隔离预约不得阻挡无关项目；运行期失败交接；旧版本整个工作台资料迁移。不得在本补丁中放宽这些边界。
