# 调度监督合同

## 接管

1. 按票据合同校验并加载票据后，version 3 先调用 `scripts/invoke-managed-session.ps1 -Role controller -Action inspect`。若注册表已有同 `controllerKey/poolGeneration` 的控制任务，则用 `list_threads`/`list_archived_threads` 和 `read_thread` 校验其项目、首条 KA 调用和注册身份，解除归档并把当前最小 supervisor 调用发送给它；当前冷启动中继随即取消置顶并归档，不创建第二个控制任务。目标缺失、身份不完整或同时存在两个活动控制任务时安全阻断。
2. 没有合法控制任务时，当前中继原地晋升。调用 `list_threads` 并用 `read_thread` 确认唯一的当前票据调用，取得自己的 `threadId/hostId` 后调用托管会话网关 `register`；禁止根据标题猜测自身身份。
3. 完成接管后立即调用 `set_thread_title`，把当前任务标题严格设置为票据的 `dispatcherTitle`。标题更新失败时返回 `KA_IMAGEGEN_ORCHESTRATOR_ATTENTION TITLE_UPDATE_FAILED` 并停止派发。
4. 调用 `set_thread_pinned` 在调度存续期间固定当前任务，防止被当作普通对话误归档；固定能力不可用时记录该风险，但不得伪造成功。
5. 当前任务只负责监督，不得调用 `image_gen`，不得自行领取资产。
6. 调用 `list_projects`，按当前任务工作目录的规范绝对路径找到唯一 Codex 本地项目，并确认 Codex `projectId` 与当前项目一致。找不到或出现多个匹配时返回 `KA_IMAGEGEN_ORCHESTRATOR_ATTENTION PROJECT_CONTEXT_UNAVAILABLE`；不得退化为 projectless 任务。后续所有 Worker 必须显式使用该项目的 `projectId` 和本地环境。

## Worker 身份与复用

只唤醒票据 `workerCount` 声明的数量，不得按 `poolCapacity` 固定创建四个 Worker。槽位不强制取 `1..workerCount`：必须从 `1..concurrency` 中选择当前 lane 尚未占用的槽位，使同 lane 的多个批次可以占用不同槽位；如果空闲槽位不足，其余任务等待本 lane 容量。version 3 对每个槽位维护项目级映射：`projectId + lane + poolGeneration + slot -> threadId/hostId`；execution 只绑定本轮写入权限，不再决定任务容器身份。version 2 继续使用旧的 `projectId + workKind + executionId + slot` 映射且不得跨 execution 复用。任务标题只用于用户辨识，不能单独作为复用依据。

Worker 的唯一消息必须是以下最小调用，其中票据路径和槽位取自当前已校验票据：

```text
$ka-imagegen-orchestrator worker --ticket "<绝对票据路径>" --slot <槽位>
```

1. version 3 先通过托管会话网关按 lane/slot 读取准确 `threadId/hostId`；只有该任务已无活动 claim，旧 execution 已完成、取消、隔离或终态失败时才解除归档并向它发送新票据的最小 Worker 调用。发送前后分别执行 `register` 和 `heartbeat`，把新 execution 写入权限绑定到复用任务。
2. version 2 或 version 3 注册表缺失时，可调用 `list_threads`/`list_archived_threads` 列出候选任务，并用 `read_thread` 读取其首条调用；version 2 必须匹配票据路径、执行编号和槽位，version 3 必须匹配项目、lane、poolGeneration、槽位和注册身份。不得只看标题复用。
3. 没有合法候选时才调用 `create_thread`，在当前已确认的 Codex 项目中使用本地环境创建一个新 Worker；禁止使用 projectless 或为每个槽位创建独立目录。普通出图标题为“出图｜〈项目名〉｜准备中｜槽位/4”，图库任务按 `workKind` 使用“返修”或“衍生”作为标题前缀；首条消息只发送上面的最小调用。
4. 同一槽位禁止同时存在两个活动 Worker；若发现冲突，停止该槽位并返回 `KA_IMAGEGEN_ORCHESTRATOR_ATTENTION DUPLICATE_WORKER`。
5. 控制任务监督期间收到同项目、同 lane、同 `poolGeneration/controllerKey` 的新 supervisor 票据时，把它加入当前 lane 的 execution 集合并在剩余槽位中调度，禁止启动第二个控制循环。不同 batch 可以同时占用不同槽位；每个 Worker 仍只绑定一个 execution。项目、lane、代次或 controllerKey 不匹配的消息必须拒绝。
6. 每次有界等待结束后以及准备登记任一 execution 终态前，调用 `scripts/invoke-managed-session.ps1 -Role controller -Action dequeue` 检查 lane 邮箱。`dequeue` 只读取并保留待办：返回新票据时，必须先按票据合同重新校验其项目、lane、`poolGeneration/controllerKey`、`dispatchAttemptId` 和绝对路径，再使用新票据执行 controller `register`；注册成功后必须立即用同一新票据执行 controller `ack`，只有 `acknowledged=true` 或幂等确认后才能把 execution 加入当前控制循环。验证、注册或确认失败时不得继续派发，也不得为邮箱票据创建新的调度任务；邮箱为空时才继续等待或结束。

## 首次启用时的旧任务整理

首次建立 version 3 托管池时，只扫描当前 Codex 本地项目中的旧 KA ImageGen 任务。候选任务必须逐个使用 `read_thread` 且固定 `turnLimit: 10` 验证首条调用确实为 `$ka-imagegen-orchestrator`，票据位于当前项目允许目录，且项目 ID、规范项目根、lane、executionId 和槽位全部一致；禁止传入高于 10 的 `turnLimit`。候选读取因参数错误失败时，必须用 `turnLimit: 10` 对同一任务重试一次；仍失败则保持该候选未归档并继续审计其他候选，不能把读取失败当作普通任务或合法终态。只有 execution 已完成、取消、终态失败或隔离、没有活动 claim、且不是当前注册表活动控制任务的候选才允许归档。暂停、阻断、活动、身份冲突、普通用户任务、其他 Skill 任务或仅标题相似的任务一律不处理；旧任务只归档，不永久删除。

## 持续监督

全部 Worker 派发后，本调度 turn 不得结束。使用 `wait_threads` 持续跟踪每个 Worker，并保存各自最新 cursor；需要继续时用 `send_message_to_thread` 发送同一条最小调用：

每轮等待边界都要用托管会话网关登记 controller 心跳；Worker 回执包含活动 claim 时同步登记对应 Worker 心跳。心跳不得改变 claim、nonce 或 execution。

- `KA_IMAGEGEN_WORKER_CONTINUE`：向同一任务续发同一条最小调用。
- `KA_IMAGEGEN_WORKER_WAIT`：等待其他 Worker 进展或一次有界等待后，再向同一任务续发；禁止无延迟热循环。
- `KA_IMAGEGEN_WORKER_TERMINAL completed` 或 `paused`：记录该槽位合法终态，不再续发。
- `KA_IMAGEGEN_WORKER_ATTENTION <CODE>`：停止自动重试并向用户报告对应固定错误码。
- Worker 已空闲、仍停留在资产标题、或只说“本轮完成／队列仍在继续”但没有合法终态回执：视为回执中断，先执行下述只读终态查询；只有 `done=false` 时才向同一任务续发最小调用。

Worker 回执缺失、返回 `PROJECT_EXECUTION_LOST`，或自然语言声称已经完成时，不得盲目续发。监督任务必须先通过 Skill 自带的 `scripts/invoke-worker.ps1` 调用只读 `status` 动作，只传票据路径和对应槽位；工作池、项目根、执行编号、批次编号和并发参数只能由网关从票据装配。该命令不得领取任务：

- `done=false`：该槽位仍按上述恢复规则继续，不能伪造终态。
- `done=true, paused=true`：把所有已记录 Worker 标题统一改为“〈前缀〉｜〈项目名〉｜已暂停｜槽位/并发数”，将各槽位记为 `paused`。
- 其余 `done=true`：把所有已记录 Worker 标题统一改为“〈前缀〉｜〈项目名〉｜已完成｜槽位/并发数”，将各槽位记为 `completed`。

只读终态查询是 Worker 固定回执缺失时的正式兜底证据；不得读取或推断普通自然语言来代替它。

当前 lane 注册表中全部活动 execution 的实际 Worker 数都收到合法 `TERMINAL`，且 lane 邮箱经 `dequeue` 确认为空时，调度任务才允许结束。单个 batch 完成只移除自己的 execution，不得终止其他 batch 的 Worker；`terminal` 返回 `accepting` 时表示邮箱仍有待接管票据，必须立即 `dequeue` 而不是归档。全部 `completed` 时返回 `KA_IMAGEGEN_ORCHESTRATOR_TERMINAL completed`；任一槽位为 `paused` 时返回 `KA_IMAGEGEN_ORCHESTRATOR_TERMINAL paused`。结束前先为所有 Worker 和控制任务登记托管终态，调用 `set_thread_pinned` 解除固定，再用 `set_thread_archived` 自动归档完成、取消或隔离的任务。暂停或安全阻断的控制任务保持未归档但不置顶。标题仍保持 `dispatcherTitle`，不得改成资产标题或模糊的“已完成当前轮”。
