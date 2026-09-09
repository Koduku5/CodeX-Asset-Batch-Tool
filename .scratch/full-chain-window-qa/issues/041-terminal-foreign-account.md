# 已确认结束的旧账号出图请求阻塞普通项目

Status: ready-for-agent
Blocked by: none

2026-09-09 实际确认：普通项目 QA 小样导表的 generation 入口经过统一 coordinator；schedulerFor 在调用普通出图 lane 前扫描所有账号容量文件。旧账号仅余一条 reservation，pending 和 withdrawal 为空，无 publication permit；对应原始 receipt 和官方 thread/read 指向同一个已经失败、未产图的调用。账号命名空间不同的具体原因尚未确认。这里不是跨季复用图片的界面占位。

GATE：Local Fix / Local Fix Only。用户已授权彻查和修复测试中发现的问题。本阶段只缩小跨账号阻塞条件：准确匹配本地调用回执和官方终态、失败且无图片/待提交结果的旧请求，不阻挡当前账号新任务。保留原账号容量、历史回执、项目文件和恢复入口；不释放或转移旧账号 reservation，不伪造账号，不重试旧请求，不放开活动、未知、身份不符或有图片待提交的请求。旧账号自身的收尾继续归原有 recovery authority。

范围：coordinator 接线、独立只读判定模块及其单元/集成测试。预算生产代码 160 行、测试 230 行，4 文件。不修改调度器 schema、容量上限、publication/quarantine authority、安装程序或业务 lane。先保存 checkpoint 041，再跑失败回归；必须证明已结束旧请求允许普通 generation lane 被扫描，活动/未知/不一致继续阻塞，旧容量文件字节不变。通过后打包实窗验证小批普通出图。任何证据不足仍阻塞，不按日期超时自动清除。

另发现卸载脚本只删除 {app}/workspace 与 {app}/.local，AppData 全局状态不会被“全部删除”清理。该问题另行处理，不能借卸载修复清空真实历史。

GATE 复核：架构检查禁止 coordinator 单体继续增大，故把原有跨账号扫描连同新增只读终态判断收敛进同一个独立模块；coordinator 仅保留构造与调用。没有改变 scheduler schema 或旧账号写入权。真实旧记录经正式 receipt 校验与官方 thread/read 确认 terminal failed / no image；原容量及调用回执字节完全不变，041-actual-terminal-proof.json。联合回归时原有重启用例的 100 ms 截止遇到 Windows 文件 I/O 竞争（单独复验 74 ms 通过）；调整为有界 2 秒，仍能发现永不结束的 manager.start 阻塞，不修改产品超时。
