# Gallery lifecycle 原子 JSON rename 诊断

2026-09-08，基于根 `7904546`。只修改 Gallery JSON 原子替换的短暂 Windows 共享冲突处理；不修改 UI、全量 runner、崩溃窗口断言或出图业务状态机。

## 实际失败与未复现边界

根 `.local/ui-failed-files-retest.log` 的 group lifecycle 子窗口 `after_lifecycle_output_candidate_sync`、`after_lifecycle_output_backup_namespace_install_before_target_identity_capture`、`after_lifecycle_output_backup_target_identity_journaled` 失败。只保留这三个窗口的临时测试副本，在默认 TMP 下 4/4（含父测试）通过，约 56 秒；在根工作树 `.node-test-tmp/group-window-diag` 独立临时根下再次 4/4 通过，约 48 秒。没有据此推断原并发失败的具体原因；原完整文件尚未结束，错误块仍待其最终汇总。

随后原复测报告 `after_lifecycle_output_retract_delete` 失败。该单窗在根工作树独立 TMP 下实测失败，日志保存于本工作树 `.local/lifecycle-retract-root-temp.log`，耗时约 23.2 秒。实际异常为：

```text
EPERM: operation not permitted, rename
.../ka-gallery-group-lifecycle-Rl2whH/.ka/state/gallery/.f88347f1-3197-45ab-901c-6f304eef6bcd.tmp
-> .../ka-gallery-group-lifecycle-Rl2whH/.ka/state/gallery/lifecycle-publication.v1.json
```

栈进入 `persistence.mjs:81 writeJsonAtomic`，上游为 `updateLifecycleOutputPublication → persistState → lifecycle-output-installation → repairLifecycleOutputs → completeLifecycleRecovery`。这次不是此前目录退役的 `EPERM scandir`，也不是资产 ID 或图片对象身份断言失败。

## 可重复的真实 Windows 共享冲突

新增回归以 PowerShell/.NET `File.Open(..., FileAccess.Read, FileShare.Read)` 打开目标 JSON，保持真实不共享 DELETE 的读句柄。收到 ready 后运行真实 Node `rename`：第一次实际 EPERM；测试随后关闭该读句柄，并让原错误继续抛出。旧代码仍整体失败，因 `writeJsonAtomic` 原先只尝试一次 rename。修改后第二次真实 rename 成功，前后使用同一份已经写入和 fsync 的临时文件，最终 JSON 正确、临时文件清理完成。没有伪造第一次原生异常，也没有声称已识别原并发场景的外部读句柄持有者。

## 最小修复与界限

- 只有 Windows 的 EACCES/EBUSY/EPERM rename 失败可重试，等待固定 15、30、60ms，最多四次尝试。累计新增计划等待不超过 105ms；不改变系统调用本身耗时或承诺整个写操作 105ms 内完成。
- 不重复制作说明生成、输出发布、JSON 序列化或 fsync；只重试同一 `.tmp → target` 原子替换。
- 每次尝试重新验证目标路径、目标是否安全文件、临时路径和 beforeWrite；同时检查目标与已同步临时文件的身份，目标被换成其他文件或目录即拒绝继续。未增加目录权限、删除目标、用非原子写替换 rename 或把永久错误当成功。
- EIO 等其他错误、非 Windows 的权限错误、耗尽重试后的原始错误均直接抛出。之前的合法 JSON 保持不变。

## 验证

- `node --test tests/gallery-atomic-rename-retry.test.mjs tests/gallery-persistence.test.mjs`：10/10 通过，约 0.9 秒。新六项覆盖真实 Windows 共享句柄、永久冲突四次上界、每次 beforeWrite 检查、目标变目录、目标被另一个普通文件替换、EIO/非 Windows 不重试；旧四项继续覆盖 fsync 顺序和不可变 JSON 发布。
- 新真实 Windows 用例旧代码先因实际 `EPERM rename` 失败，修改后两次 rename 成功，约 0.65 秒（含 PowerShell 启动）。
- 修改后在根 `.node-test-tmp/group-window-diag` 运行三个指定窗口及 retract_delete：6/6（含两个父测试）通过，约 58.7 秒。临时诊断副本仅过滤窗口数组，所有原断言和清理 hook 保留；副本不提交。
- `git diff --check` 通过；未停止原复测进程或用户服务，未重复全量。

原三个并发失败是否均属于此错误，须以原运行最终错误块为准，不能用定向通过取代该核对。
