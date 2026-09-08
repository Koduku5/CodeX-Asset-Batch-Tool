# Gallery junction 竞争测试的观察句柄干扰

2026-09-08，产品基线 `8c4571f` 与 `f32da9a`。本轮没有修改产品实现、测试断言、runner、权限或用户项目。

## 已确认的原复测错误

根 `.local/ui-failed-files-retest-failures.json` 已完整输出。此前三个 delete crash 窗口、retract_delete 及两条 derivation batch 都明确落在 Gallery `writeJsonAtomic` 的 `.tmp → JSON` EPERM rename，与 `f32da9a` 修复匹配；不再只是根据定向通过推断。

其余检查对象：gallery-service 中五个 output-directory junction 攻击窗口、一个 cached-read 根替换窗口、一个 gallery-state junction 窗口，以及 image-generation-receipt 中的 intermediate-directory junction 窗口。

## 根因证据

原测试在 fault hook 内先设置 `swapped = true` 或 `escapedDirectory`，然后执行 Node `rename` 搬走目录并创建 junction。临时诊断副本仅在这一步捕获并打印真实错误，不改变业务和断言。在根工作树 `.node-test-tmp/group-window-diag` 下：

- 五个 output junction 窗口中四个重复失败。四条 `FIXTURE_SWAP_FAILED` 都是 hook 自身 `rename(outputDirectory, escapedDirectory)` 的 EPERM。外部 escaped 目录从未创建。
- 测试外层 `assert.rejects` 把准备动作异常也视为“业务拒绝”，后续访问 escaped 目录才出现次生 ENOENT。不是业务删除了外部目录。
- receipt 单窗同样先 `rename(formal/nested, formal/nested-owned)` EPERM；提前置位的 swapped 标志通过，后续 `rm(formal/nested)` 操作的仍是原真实目录，产生次生 ERR_FS_EISDIR。
- 给诊断副本接现有 renameWithRetry（八次重试）仍然失败，不能靠增加等待保证测试准备动作成立。

对应实际日志位于本工作树 `.local/gallery-junction-diagnostic.log`、`.local/gallery-junction-retry-diagnostic.log`、`.local/receipt-junction-hook.log`。

最小真实实验：新建 `parent/child`，打开 `node:fs.watch(child)`，保持观察者打开后尝试 `fs.rename(parent, moved)`，立即 EPERM。现有 `moveDirectoryNoReplace` 在相同条件也返回 EACCES。关闭观察者后目录可清理。说明在当前 Windows 上，子目录观察句柄可以阻止祖先目录移动；这与“竞争攻击已经成功，业务错误访问外部目录”不同。没有识别根工作树实际外部观察者所属进程，也没有停止用户服务或观察者。

## 原测试原断言的定向验证

不指定 TMP/TEMP 覆盖，使用当前会话默认系统临时根 `C:/Users/LIUZHU~1/AppData/Local/Temp`，产品代码不变：

`tests/gallery-service.test.mjs` 精确选择以下七个原失败测试，7/7 通过，约 25.6 秒，日志 `.local/gallery-junction-os-temp.log`：

1. cached reads fail closed when the project root changes after PNG verification
2. current candidate creation never follows a swapped output directory junction
3. current rollback never restores a backup through a swapped output directory junction
4. current detach never follows a swapped output directory junction outside the project root
5. current cleanup never acquires an owned file through a swapped output directory junction
6. current cleanup never deletes a private file through a swapped output directory junction
7. current journal deletion never follows a swapped gallery-state junction

`tests/image-generation-receipt.test.mjs` 原测试 `formal-output publication revalidates an intermediate directory immediately before install`：1/1 通过，约 3.25 秒，日志 `.local/receipt-junction-os-temp.log`。

真实 junction 创建、原文件保留、外部目录不可写、根替换拒绝及临时图片保留断言全部保留。没有跳过这些测试，也没有把 EPERM 加入预期业务错误列表。临时诊断副本已移除，不提交。

本轮结论是原 8 个测试失败由受观察目录中的攻击准备动作失败引出；在可以完成准备动作的默认系统临时根下，原安全断言通过。统一测试临时根是否迁出工作树由根任务决定，本子任务没有擅改 runner 或全量结果。

## Fault fixture 可靠性修正

根任务随后要求把准备动作与业务拒绝分开：六个 junction fault fixture 和 receipt fixture 仅在 rename 与 junction 都成功后设置完成标志，并保存准备动作的原始异常。预期业务拒绝的断言先检查准备动作未失败，避免又把 rename EPERM 当成已验证的安全拒绝。Gallery 的 expectCode 辅助断言在收到非业务异常时输出实际 stack，保留原本的类型与错误码要求。没有给准备动作追加重试、跳过、权限调整或弱化外部文件保留断言。

修改后同一组原测试在默认系统 TMP 再次 7/7 + 1/1 通过，约 26.3 秒和 3.5 秒。另在根受观察 TMP 下运行 receipt 单窗，仍明确失败，但首要错误已变为 `ifError got unwanted exception: EPERM ... rename nested → nested-owned` 并保留原 fault hook 栈；不再误报后续 EISDIR。该预期环境失败记录在 `.local/receipt-junction-setup-visible.log`，未记作通过。
