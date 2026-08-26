# 图库 Worker 合同

## 启动与命令边界

1. 仅接受 `workKind` 为 `gallery-revision` 或 `gallery-derivation` 的票据；除票据外，`--slot` 必须出现一次且为 1–`workerCount` 的整数。
2. version 3 开始领取前必须用托管会话网关登记当前 lane/slot 的任务身份；每次领取、回写和等待边界更新心跳及当前 execution/claim。合法终态先登记 `terminal`，再自动归档；暂停只登记 paused 并归档 Worker，不得撤销受保护 claim。
2. 标题前缀由票据唯一决定：`gallery-revision` 使用“返修”，`gallery-derivation` 使用“衍生”。先把当前任务标题设置为“〈前缀〉｜〈项目名〉｜准备中｜槽位/并发数”。
3. 只通过当前 Skill 的 `scripts/invoke-worker.ps1` 调用队列。每次只传票据路径、当前槽位、动作和该动作必需的结果参数；不得直接调用 `node.ps1`、`imagegen_worker.mjs`，不得提供工作池、项目根、执行编号、批次编号、并发数或恢复标记，也不得直接编辑队列、进度、锁、回执或票据。
4. 命令语义固定为：首次领取使用 `start`；领取后保存返回的 `claimId`；成功后使用 `complete-and-next` 并传同一 `claimId` 与 ImageGen 返回 PNG 绝对路径；失败后使用 `fail-and-next` 并传同一 `claimId` 与固定大写错误码。

所有 PowerShell 调用严格使用票据合同中的唯一 Worker 网关形态和错误处理，不得另写命令模板。`resume=true` 只表示网关路由后的 `start` 会恢复本槽位的既有 claim，不允许读取恢复文件。

## 生成循环

1. 运行领取命令。若返回资产，立即用返回的 `assetName` 把标题更新为“〈前缀〉｜〈项目名〉｜〈assetName〉｜槽位/并发数”。
2. 将返回的 `imagegenRequest.execScript` **逐字、完整地**作为下一次 `exec` 工具调用正文，不得重新抄写 Prompt，不得调整该脚本的变量、参数、空白或调用顺序。该脚本是本 claim 唯一获准的 ImageGen 调用，内部已经把 `imagegenRequest.prompt` 和 `referenced_image_paths` 固化为静态值。
   - 必须保留脚本末尾的 `generatedImage(result);`，由它返回结构化图片和精确保存路径。
   - 禁止改成 `text(result)`、`text(JSON.stringify(result))`、`JSON.stringify`、`console` 或其他文本输出；普通 PNG 的 base64 会使文本输出被截断，从而丢失保存路径并导致落库证据失败。
   - 禁止自行再次调用 `image_gen`，不得读取项目资料、拼接约束或改写 Prompt，也不得把历史源图额外添加为 Prompt 重绘参考图。
3. 每次领取后立即保存返回的 `claimId`。成功后立即运行 `complete-and-next` 并传回同一 `claimId` 和图片绝对路径；失败后必须在同一 turn 立即运行 `fail-and-next` 并传回同一 `claimId`。能识别原因时用对应固定大写错误码，否则使用 `UNKNOWN_FAILURE`。
4. `complete-and-next` 或 `fail-and-next` 返回下一条资产时继续循环；它们已经领取该资产，不得再运行 `start`。不得覆盖源图或正式资产图，也不得自行设置图库当前版本。
5. 每个 Codex turn 最多调用 6 次 `image_gen`。达到上限且已持有下一条 claim 时，保留该 claim 和资产标题，返回 `KA_IMAGEGEN_WORKER_CONTINUE` 后结束本 turn；调度任务续发相同最小调用时继续当前 claim，不得重新领取。

`complete-and-next` 非零退出后，必须使用同一 `claimId` 调用 `fail-and-next`。固定脚本会先恢复已经生成、暂存或进入提交阶段的结果；恢复成功时返回 `recovered`，不得把它登记成失败。只有确实没有可恢复结果或存在确定性完整性冲突时才返回 `failed`。若错误包含提示词证据或 Prompt 不一致，错误码使用 `PROMPT_INTEGRITY_FAILURE`；其他完成提交错误使用 `PERSISTENCE_FAILURE`。只有该恢复/失败登记本身也无法完成时才返回 `KA_IMAGEGEN_WORKER_ATTENTION <CODE>`。失败登记成功前不得领取下一条、生成下一张或结束；不得删除或伪造锁，也不得伪造继续或终态。

## 终止门禁

只有 `start`、`complete-and-next` 或 `fail-and-next` 的真实返回值为 `done=true` 才允许结束：

- `paused=true`：标题改为“〈前缀〉｜〈项目名〉｜已暂停｜槽位/并发数”，返回 `KA_IMAGEGEN_WORKER_TERMINAL paused`。
- `busy=true`：标题改为“〈前缀〉｜〈项目名〉｜准备中｜槽位/并发数”，返回 `KA_IMAGEGEN_WORKER_WAIT`；等待调度任务续发。
- 其余 `done=true`：标题改为“〈前缀〉｜〈项目名〉｜已完成｜槽位/并发数”，返回 `KA_IMAGEGEN_WORKER_TERMINAL completed`。

禁止用“当前轮可领取任务已完成”“队列仍在继续处理”或类似自然语言提前退出。
