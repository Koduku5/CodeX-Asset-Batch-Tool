# Windows 候选目录 EPERM 诊断与修复

2026-09-08。接续 `receipt-cleanup-diagnosis.md`：之前只修复清理重试放大；本次定位并修复业务删除目录后留下 delete-pending 名称的原因。没有修改全量 runner、测试超时、目录权限或用户项目数据。

## 复现证据

全量失败汇总位于根工作树 `.local/ui-final-node-failures.json`；81 个失败中 63 个出现候选目录 `EPERM scandir`。原 receipt fixture 的候选目录普通 `lstat` 可读，`readdir` 却 EPERM。完整路径既有 238 字符，也有 291 字符，不能以长路径统一解释。

代表场景是 `tests/gallery-delivery-export.test.mjs` 的 `complete season export uses adopted versions, five categories, bound/unbound external and independent supplements`：

- 原始复现日志：根工作树 `.local/ui-final-export-repro.log`，约 18.6 秒后在 after-hook 清理 `.gallery-current.candidate-*` 时报 EPERM。
- 临时诊断副本仅移除清理 hook、保留 fixture；业务断言自身通过。在本工作树 TMP 路径没有残留；换成原根工作树 `.node-test-tmp/run-diag06` 后，业务通过但立即扫描发现一个不可枚举的空候选目录。此时清理 hook 从未运行，证明问题在业务目录退役阶段，清理报错只是暴露它。
- 保留的后一份证据根是 `C:/Users/liuzhuonan/.codex/worktrees/2dd7/CodeX-Asset-Batch-Tool/.node-test-tmp/run-diag06/gallery-export-7RvmzS`，候选名包含 `41e4e83d-fba8-4272-a617-cf20acd97d58.gallery-current.candidate-2e110b09-799f-4aa7-b90c-5ee2b02dc327`。未删除此证据或改权限。诊断测试副本不提交。

独立的真实 watcher 实验消除了业务和路径长度变量：创建空目录、启动真实目录 watcher、捕获目录对象身份并调用 `removeDirectoryExact`。旧实现返回成功后 `lstat` 仍存在且 `readdir` 为 EPERM；关闭 watcher 后两者立即 ENOENT。Vite watcher 和直接 `node:fs.watch(candidate)` 都能重现。未识别原根工作树观察句柄属于哪个进程，因此不把某个具体编辑器或服务当作已证实的句柄持有者。

## 原因与最小变更

Windows `ExactNamespaceMove.Delete` 原先对目录也调用 `SetFileInformationByHandle(FileDispositionInfo=4)`。这一语义要等所有已打开句柄关闭才移除名称；外部观察者允许共享删除，但继续持有目录句柄时，名称会持续处于不可枚举的 delete-pending 状态。

只对目录使用 `FileDispositionInfoEx=21`、32 位 `DELETE | POSIX_SEMANTICS` 标志（0x1 | 0x2）。本次删除句柄退出时名称就消失，观察者继续持有的是旧对象。普通文件仍使用原 disposition。仍在同一个已验证句柄内执行删除：root 路径约束、reparse 检查、精确 inode/device/size/time 校验、CreateFile 的访问/共享权限全部未改变；不递归、不忽略只读属性、不扩大目标、不做路径式 fallback。

官方依据：

- [Microsoft FILE_DISPOSITION_INFORMATION_EX](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/ntddk/ns-ntddk-_file_disposition_information_ex)：解释 POSIX 标志使名称在该删除句柄关闭时消失，其他既有句柄可继续访问旧对象。
- [Microsoft FILE_INFO_BY_HANDLE_CLASS](https://learn.microsoft.com/en-us/windows/win32/api/minwinbase/ne-minwinbase-file_info_by_handle_class)：确认 FileDispositionInfoEx 的枚举位置（21）。
- [Microsoft 文件系统协议 FileDispositionInformationEx](https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-fscc/2e860264-018a-47b3-8555-565a13b35a45)：32 位标志结构及 DELETE/POSIX 数值。

不支持该信息类/操作的系统或文件系统返回 ENOTSUP（原生错误 1/50/87/120）；没有退回旧语义后宣称已完成退役。回归验证上层收到 ENOTSUP 立即失败、不重试、不转路径删除且目录保留。当前机器真实执行了 Ex 成功路径；未声称在旧 Windows 或不支持 Ex 的真实卷上验收。已经被旧调用标为 delete-pending 的历史现场仍需其原观察句柄关闭，此修复不改写那些旧现场。

## 定向回归

1. 新增 `tests/exact-namespace-watched-directory.test.mjs`：旧产品代码真实先红，`removeDirectoryExact` 后期望 ENOENT 未发生；修改后 4/4 通过。覆盖观察者仍打开时名称立即移除、同名重建不能被旧身份删除、非空目录与邻居保留、不支持时安全失败。
2. 与 `tests/gallery-lifecycle-candidate-writer.test.mjs` 同跑，合计 8/8 通过，约 3.8 秒；包括 junction 边界与已记录对象绑定。
3. receipt 定向 `prepared Gallery blob preserves a same-bytes` / `discarding a prepared Gallery blob never deletes` / `prepared Gallery blob replays every namespace`：共 7/7 通过，约 20.4 秒，含四个崩溃恢复窗口。
4. 将 TMP/TEMP 指向原根工作树 `.node-test-tmp/run-diag06`，重跑原始完整季导出用例（带原 after-hook）：1/1 通过，约 17.5 秒。没有停止 4173 或任何用户观察服务。
5. `git diff --check` 通过；未再次运行全量。上述定向证据证明具体删除故障被修复，不代表其他 18 个非 EPERM 失败均已解决。
