# Codex TypeScript SDK 更新验证

日期：2026-09-08

按用户要求，将根项目及安装包 sidecar 的 `@openai/codex-sdk` 从 0.149.1 固定更新为 0.153.4。官方 npm registry 查询时，`latest` 为 0.153.4，`alpha` 为 0.154.0-alpha.6；采用稳定版。SDK 依赖的 `@openai/codex` 和六个平台的 CLI 包同步固定到 0.153.4。

根项目保留 lockfileVersion 2，sidecar 保留 lockfileVersion 3。逐项比较两份锁文件，除根依赖声明及 Codex SDK/CLI 包以外，其余依赖记录相同。npm 11 在更新时移除了一条与本次无关的 `@emnapi/wasi-threads` 记录，导致 `npm ci` 报缺项；恢复原记录后，根项目与 sidecar 的干净安装均成功。

[官方 SDK 文档](https://learn.chatgpt.com/zh-Hans/docs/codex-sdk)说明 TypeScript 库支持启动、继续和恢复本地线程。对比实际安装包，0.149.1 与 0.153.4 的 SDK JavaScript 实现相同；类型文件新增 `persistent` 推理档位，现用接口不受影响。本次更新依赖和配套 CLI，不修改资产提取业务逻辑或用户的模型配置。

## 验证结果

- 更新前运行时解析、SDK 选项及打包基线：16 项通过。
- 更新后上述模块、资产 Agent 和 screenplay turn ports：61 项通过，覆盖超时/取消、流式异常、确定调用身份及生产说明恢复。
- `npm run typecheck`、`npm run build`、`npm run check:version` 通过。
- 根项目和 sidecar 的 `npm ci --ignore-scripts` 均成功；sidecar 的依赖树确认 SDK/CLI 均为 0.153.4。
- 使用实际 SDK 0.153.4、项目运行时解析器选定的实际 CLI 0.153.4，以及生产 `createCodexSdkOptions`，完成四项本机协议验证：流式结构化输出、恢复同一会话、取消进行中的请求、通过 App Server 读取完成及取消后的状态。结果全部通过；状态读取没有重新调用模型。

协议验证使用独立测试环境和只监听 `127.0.0.1` 的固定 Responses 模拟服务，不读取用户认证或剧本，不调用真实模型。它验证 SDK 与运行时的兼容和状态行为，不代表真实剧本提取质量的评测。

复验入口：`.scratch/background-runtime/verify-sdk-update.mjs`，参数为测试输出目录。

改动分为依赖更新和验证记录两次提交。第一步预算为 5 个文件、300 行，包含跨平台生成锁文件；确认无其他依赖变化。第二步仅保留验证脚本和说明，不增加运行时依赖。
