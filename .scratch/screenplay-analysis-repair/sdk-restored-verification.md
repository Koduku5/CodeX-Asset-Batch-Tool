# SDK 路由与提示词装填复核

2026-09-10，使用当前恢复后的 `prompt-branch-classification/sdk-attempt.mjs`、`sdk-runner.mjs` 和 `model-output.mjs` 运行：

```text
node .scratch/prompt-fill-sdk/verify-sdk.mjs <临时目录>
```

结果：

- `real-sdk-structured-filling`：通过；SDK 使用固定 JSON schema，宿主恢复资产键和占位符字段。
- `real-sdk-reference-then-fill`：通过；参考图先由 SDK 分析，再把已保存观察传给提示词装填。
- `real-sdk-cancellation-and-process-cleanup`：通过；AbortSignal 取消 SDK 子进程，未保存不完整结果。
- SDK 版本与 CLI：0.153.4。
- 使用独立临时 `CODEX_HOME` 和本机固定响应服务；没有真实模型调用，也没有写入用户项目。

另外，分类／服务回归 80 项、类型检查和服务入口导入检查通过。处理速度 `analysisConcurrency` 只用于 SDK runner 的页面任务并发；原有分类自动重试仍由 SDK runner 保持首次失败后的独立重试，不接入分析阶段的五次失败预算。
