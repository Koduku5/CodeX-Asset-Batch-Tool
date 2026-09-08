# Receipt 定向挂起诊断

2026-09-08，基于 `70ad0c4`；只处理 `tests/image-generation-receipt.test.mjs` 的测试清理，不修改业务、全量 runner 或超时断言。

## 原全量进程的只读证据

- 原子进程 PID 52140，父进程 54148，命令末尾 `tests/image-generation-receipt.test.mjs`；14:02:57 启动，超过二十分钟仍在，CPU 约 7 秒，无子进程。
- 原临时根 `.node-test-tmp/run-2kXOc0/ka-generation-receipt-tnyXQo` 的其他文件已被移除，仅剩候选目录的祖先树，符合 `context.after` 递归清理进入重试的现场。
- 对下列目录执行 Node `fs.readdir`，均返回 `code: EPERM, syscall: scandir`；`lstat` 均为普通目录、非符号链接，mtime 为 14:03:59。
  - `输出/资产图/角色/.CHAR-001-EP1_阿青.png.1c78f4703f3ad92fb92f9644ab50a28a.publish-candidate-f9ec0a63-8aca-43a0-922b-91c6a5e4c246`
  - `cache/图库/blobs/43/.431ced6916a2a21a156e38701afe55bbd7f88969fbbfc56d7fe099d47f265460.1c78f4703f3ad92fb92f9644ab50a28a.publish-candidate-081369ea-35d1-4b32-81e4-48e721d2b4e1`
- 两个完整路径分别为 238 和 291 字符，因此不能简单断言是“超过 260 字符”导致全部失败。没有改写、删除这些原进程使用中的对象；停止原全量子进程由根代理单独授权另一 agent 处理。

## 放大机制和修复边界

实际 Node 的 `internal/fs/rimraf` 中，`_rmchildren` 对每个子路径再次调用 `rimraf(childPath, options, ...)`，而每个 `rimraf` 都独立应用 `maxRetries`。本文件原 Windows 清理包装设置 `maxRetries: 10, retryDelay: 100`。叶子目录持续 `EPERM` 时，父层又重试整个已经耗尽预算的子树；重试量会随深度相乘，不能理解成整个清理最多等待 5.5 秒。

改用测试专用 `removeTestTree`：每次原生递归 `rm` 设 `maxRetries: 0`，由最外层保留最多十次重试和 100、200、…、1000ms 等待。仍保留 `recursive`、`force` 和最终原始 filesystem error；不吞错误，不修改 ACL，不使用跨 shell 删除，不扩大目标范围。不修改全量 runner。

这解决的是 **fixture 清理重试放大导致挂起**，不等同于查明最初 `EPERM` 的底层触发原因，也不等同于修复全量中其他业务失败。

## 定向验证

- 可疑的 `project integrity blocks generation normal and recovery publication at the final boundary` 独立运行：5/5 通过，约 36 秒；不能把其 `beforeFinalCommit.promise` 无条件当作本次挂起根因。
- `node --test tests/remove-test-tree.test.mjs`：2/2 通过。验证持续 EPERM 在 11 次最外层尝试后原样抛出、累计计划等待 5500ms、内部原生清理不启用嵌套重试；同时验证短暂 EPERM 可恢复，EIO 不被掩盖。
- 在本任务工作树的 `.node-test-tmp/receipt-diag-long` 设置 `TMP/TEMP`，独立运行整个 receipt 文件：88/88 通过，约 285 秒，没有复现全量中的 EPERM。诊断命令仅给该次进程加 `--test-timeout=60000` 以避免诊断自身无限等待，未修改测试超时配置或任何断言；没有测试触发该截止时间。这轮在清理代码修改前启动，作为原业务与长路径条件的基线。
- 接入新清理辅助函数后，再运行真实 `formal reference reaches a claimed ImageGen request and its completed result is the target primary`：1/1 通过，约 9 秒，正式出图与 fixture 清理均完成。
- `git diff --check` 通过。未重跑全量测试。
