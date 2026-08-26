# 调度票据合同

## 读取与校验

校验必须调用 Skill 自带的 `scripts/validate-ticket.ps1`，把 `--ticket` 的原始绝对路径作为唯一的
`-TicketPath` 参数，并且只使用该脚本成功返回的 JSON。禁止临场重写、翻译或简化校验逻辑。脚本非零退出、
输出无法解析或字段缺失时，返回 `KA_IMAGEGEN_ORCHESTRATOR_ATTENTION INVALID_TICKET` 并停止。

Worker 的领取、回写和状态查询必须调用 Skill 自带的 `scripts/invoke-worker.ps1`。该网关会在每次命令内
复用同一票据合同重新校验并按 `workKind` 精确选择工作池；调用方不得直接调用底层 Node Worker，也不得
向网关提供工作池、项目根、执行编号、批次编号、并发数或恢复标记。

1. `--ticket` 必须出现一次且只出现一次，值必须是绝对路径。不要接受粘贴的 JSON、XML payload、网络地址或第二个票据。
2. 必须实际调用本地文件系统工具读取该文件，不得只根据路径、当前工作目录或经验猜测其有效性。确认它是普通文件而不是符号链接，文件字节数必须大于 0 且不超过 65,536 字节，读取期间没有更换。
3. JSON 必须严格匹配以下一种形态，不允许混合字段：
   - version 2 旧票据继续按旧合同读取。
   - version 3 普通资产出图：原字段之外必须严格包含 `lane`、`poolGeneration`、`controllerKey`、`dispatchAttemptId`、`poolCapacity`、`workerCount`。
   - version 3 图库任务：再增加 `workKind`、`batchId`、`resume`；`workKind` 只能是 `gallery-revision` 或 `gallery-derivation`，并与 `lane` 相同。
4. `version` 必须为 `2` 或 `3`，新任务必须使用 `3`；`kind` 必须为 `ka-imagegen-orchestrator`，`executionId` 必须匹配 `execution-[a-f0-9]{32}`，`concurrency` 必须是 1–4 的整数，两个根路径必须是绝对路径。version 3 的 `poolCapacity` 必须为 4，`workerCount` 必须为 1–`concurrency`，调度身份字段必须严格有效。
5. version 2 继续校验旧标题；version 3 标题必须分别严格等于 `出图调度｜项目名｜运行中`、`返修调度｜项目名｜运行中` 或 `衍生调度｜项目名｜运行中`。图库任务的 `batchId` 必须匹配 `rev-batch-[a-f0-9]{32}`，其十六进制部分必须与 `executionId` 一致；`resume` 必须为布尔值。
6. 任何未知字段、空文本、格式错误、文件变化或真实读取失败都必须停止，返回 `KA_IMAGEGEN_ORCHESTRATOR_ATTENTION INVALID_TICKET`，不得猜测或修补；没有执行文件检查时禁止返回 `INVALID_TICKET`。

## Worker 网关

在 PowerShell 中使用任务专用变量，按以下唯一形态调用；不要拼接后交给第二个 shell 解释，也不要把命令
输出嵌进 JavaScript 字符串再解析：

```powershell
$kaWorkerGateway = Join-Path $kaSkillRoot 'scripts\invoke-worker.ps1'

# 只读状态
$kaResultText = & $kaWorkerGateway `
  -TicketPath $kaTicketPath -Slot $kaSlot -Action status

# 首次领取
$kaResultText = & $kaWorkerGateway `
  -TicketPath $kaTicketPath -Slot $kaSlot -Action start

# 成功回写并领取下一项
$kaResultText = & $kaWorkerGateway `
  -TicketPath $kaTicketPath -Slot $kaSlot -Action complete-and-next `
  -ClaimId $kaClaimId -GeneratedPath $kaGeneratedPath

# 失败登记并领取下一项
$kaResultText = & $kaWorkerGateway `
  -TicketPath $kaTicketPath -Slot $kaSlot -Action fail-and-next `
  -ClaimId $kaClaimId -ErrorCode $kaErrorCode
```

每次调用后必须先检查 `$LASTEXITCODE`，成功时才把 `$kaResultText` 用 `ConvertFrom-Json -Depth 100`
解析。网关非零退出时不得绕过它直调内部脚本，也不得自行改换工作池；使用最后一个固定 stderr 错误码返回
`KA_IMAGEGEN_WORKER_ATTENTION <CODE>`。`INVALID_TICKET` 仍按本合同的票据错误处理。

## 数据边界

- 票据不含资产、Prompt 或队列内容。不得读取项目中的剧本、资产表、Prompt Catalog、分支注册表或其他资料来补充它。
- 票据只提供现有队列的调度坐标；它无权重建队列、重新智能匹配、改写 Prompt、清空进度或重跑已完成资产。
- 不要在任何用户可见文本中复述票据。需要报告问题时只给固定回执和不含路径的短错误码。
- Worker 的 `start`、`complete-and-next`、`fail-and-next` 返回值是唯一领取与终态证据；任务标题和普通自然语言都不是队列状态源。
