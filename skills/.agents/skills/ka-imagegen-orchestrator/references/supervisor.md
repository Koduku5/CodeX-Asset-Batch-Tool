# 调度监督合同

## 接管

1. 按票据合同校验并加载票据后，立即调用 `set_thread_title`，把当前任务标题设置为票据的 `dispatcherTitle`，即“〈项目名〉项目调度会话”。标题更新失败时返回 `KA_IMAGEGEN_ORCHESTRATOR_ATTENTION TITLE_UPDATE_FAILED` 并停止派发。
2. 调用 `set_thread_pinned` 在调度存续期间固定当前任务，防止被当作普通对话误归档；固定能力不可用时记录该风险，但不得伪造成功。
3. 当前任务只负责监督，不得调用 `image_gen`，不得自行领取资产。

## Worker 身份与复用

对票据声明的每个槽位维护唯一映射：`projectId + generation + slot -> threadId/hostId`。任务标题只用于用户辨识，不能单独作为复用依据。

Worker 的唯一消息必须是以下最小调用，其中票据路径和槽位取自当前已校验票据：

```text
$ka-imagegen-orchestrator worker --ticket "<绝对票据路径>" --slot <槽位>
```

1. 优先复用本调度任务已记录的准确 `threadId/hostId`。
2. 调度任务被重新唤起但内存映射丢失时，可调用 `list_threads` 列出候选任务，并用 `read_thread` 读取其首条调用；只有票据路径、执行编号和槽位都与当前票据一致时才能恢复映射。不得只看标题复用。
3. 没有合法候选时才调用 `create_thread` 创建一个新 Worker。新任务沿用当前软件 Skills 工作目录，初始标题为“出图｜〈项目名〉｜准备中｜槽位/并发数”，首条消息只发送上面的最小调用。
4. 同一槽位禁止同时存在两个活动 Worker；若发现冲突，停止该槽位并返回 `KA_IMAGEGEN_ORCHESTRATOR_ATTENTION DUPLICATE_WORKER`。

## 持续监督

全部 Worker 派发后，本调度 turn 不得结束。使用 `wait_threads` 持续跟踪每个 Worker，并保存各自最新 cursor；需要继续时用 `send_message_to_thread` 发送同一条最小调用：

- `KA_IMAGEGEN_WORKER_CONTINUE`：向同一任务续发同一条最小调用。
- `KA_IMAGEGEN_WORKER_WAIT`：等待其他 Worker 进展或一次有界等待后，再向同一任务续发；禁止无延迟热循环。
- `KA_IMAGEGEN_WORKER_TERMINAL completed` 或 `paused`：记录该槽位合法终态，不再续发。
- `KA_IMAGEGEN_WORKER_ATTENTION <CODE>`：停止自动重试并向用户报告对应固定错误码。
- Worker 已空闲、仍停留在资产标题、或只说“本轮完成／队列仍在继续”但没有合法终态回执：视为中断，向同一任务续发最小调用。

只有所有槽位都收到合法 `TERMINAL`，调度任务才允许结束。全部 `completed` 时返回 `KA_IMAGEGEN_ORCHESTRATOR_TERMINAL completed`；任一槽位为 `paused` 时返回 `KA_IMAGEGEN_ORCHESTRATOR_TERMINAL paused`。结束前调用 `set_thread_pinned` 解除当前调度任务固定状态，标题仍保持 `dispatcherTitle`，不得改成资产标题或模糊的“已完成当前轮”。
