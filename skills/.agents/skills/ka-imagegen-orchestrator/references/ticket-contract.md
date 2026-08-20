# 调度票据合同

## 读取与校验

校验必须调用 Skill 自带的 `scripts/validate-ticket.ps1`，把 `--ticket` 的原始绝对路径作为唯一的
`-TicketPath` 参数，并且只使用该脚本成功返回的 JSON。禁止临场重写、翻译或简化校验逻辑。脚本非零退出、
输出无法解析或字段缺失时，返回 `KA_IMAGEGEN_ORCHESTRATOR_ATTENTION INVALID_TICKET` 并停止。

1. `--ticket` 必须出现一次且只出现一次，值必须是绝对路径。不要接受粘贴的 JSON、XML payload、网络地址或第二个票据。
2. 必须实际调用本地文件系统工具读取该文件，不得只根据路径、当前工作目录或经验猜测其有效性。确认它是普通文件而不是符号链接，文件字节数必须大于 0 且不超过 65,536 字节，读取期间没有更换。
3. JSON 必须严格匹配以下一种形态，不允许混合字段：
   - 普通资产出图：`version`、`kind`、`projectId`、`projectName`、`dispatcherTitle`、`projectRoot`、`softwareScriptsRoot`、`executionId`、`concurrency`。
   - 图库任务：在以上字段中增加 `workKind`、`batchId`、`resume`；`workKind` 只能是 `gallery-revision` 或 `gallery-derivation`。
4. `version` 必须为 `2`，`kind` 必须为 `ka-imagegen-orchestrator`，`executionId` 必须匹配 `execution-[a-f0-9]{32}`，`concurrency` 必须是 1–4 的整数，两个根路径必须是绝对路径。
5. 普通资产出图的 `dispatcherTitle` 必须严格等于 `projectName + "项目调度会话"`。图库任务的 `batchId` 必须匹配 `rev-batch-[a-f0-9]{32}`，其十六进制部分必须与 `executionId` 一致；`resume` 必须为布尔值；返修标题必须等于 `projectName + "返修项目调度会话"`，衍生标题必须等于 `projectName + "衍生项目调度会话"`。
6. 任何未知字段、空文本、格式错误、文件变化或真实读取失败都必须停止，返回 `KA_IMAGEGEN_ORCHESTRATOR_ATTENTION INVALID_TICKET`，不得猜测或修补；没有执行文件检查时禁止返回 `INVALID_TICKET`。

## 数据边界

- 票据不含资产、Prompt 或队列内容。不得读取项目中的剧本、资产表、Prompt Catalog、分支注册表或其他资料来补充它。
- 票据只提供现有队列的调度坐标；它无权重建队列、重新智能匹配、改写 Prompt、清空进度或重跑已完成资产。
- 不要在任何用户可见文本中复述票据。需要报告问题时只给固定回执和不含路径的短错误码。
- Worker 的 `start`、`complete-and-next`、`fail-and-next` 返回值是唯一领取与终态证据；任务标题和普通自然语言都不是队列状态源。
