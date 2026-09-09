# 运行期失败应立即进入恢复交接

Status: ready-for-agent
Blocked by: none

运行期 grant catch 与重启存在同一遗漏：只有成功图片 receipt 才释放本地执行槽；非配额类的官方失败返回 protected_recovery，但 image_started 继续被本地租约续期。需要在 catch 中复用已测试的 exact 终态读取，不必等用户重启。

GATE: Local Fix / Local Fix Only，grant controller 与 coordinator 回归 2 文件，预算 120 行；快照 rollback/007-live-terminal-handoff。错误处理后先读取原 receipt，通过当前账号 exact 官方快照证明终态后交接给既有 RecoveryPort，不直接释放全局容量、不自动重试。未知/活跃保持原保护。验证 real scheduler + live grant throw 路径，先红测、后验证失败与活跃对照。
