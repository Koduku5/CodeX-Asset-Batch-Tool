# 调度票据合同

## 读取与校验

1. `--ticket` 必须出现一次且只出现一次，值必须是绝对路径。不要接受粘贴的 JSON、XML payload、网络地址或第二个票据。
2. 只读取该文件；确认它是普通文件而不是符号链接，大小为 1–64 KiB，读取期间没有更换。
3. JSON 必须只有以下字段：`version`、`kind`、`projectId`、`projectName`、`dispatcherTitle`、`projectRoot`、`softwareScriptsRoot`、`executionId`、`concurrency`、`createdAt`。
4. `version` 必须为 `1`，`kind` 必须为 `ka-imagegen-orchestrator`，`executionId` 必须匹配 `execution-[a-f0-9]{32}`，`concurrency` 必须是 1–4 的整数，两个根路径必须是绝对路径，`createdAt` 必须是有效 ISO 时间。
5. `dispatcherTitle` 必须严格等于 `projectName + "项目调度会话"`。任何未知字段、空文本、格式错误、文件变化或读取失败都必须停止，返回 `KA_IMAGEGEN_ORCHESTRATOR_ATTENTION INVALID_TICKET`，不得猜测或修补。

## 数据边界

- 票据不含资产、Prompt 或队列内容。不得读取项目中的剧本、资产表、Prompt Catalog、分支注册表或其他资料来补充它。
- 票据只提供现有队列的调度坐标；它无权重建队列、重新智能匹配、改写 Prompt、清空进度或重跑已完成资产。
- 不要在任何用户可见文本中复述票据。需要报告问题时只给固定回执和不含路径的短错误码。
- Worker 的 `start`、`complete-and-next`、`fail-and-next` 返回值是唯一领取与终态证据；任务标题和普通自然语言都不是队列状态源。
