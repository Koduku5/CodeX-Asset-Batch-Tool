# 剧本召回验收与采证

`screenplay-analysis-report.mjs` 只读采证，不调用模型。`verify-screenplay-recall-live.mjs` 会实际调用配置为 `gpt-6-astra / low` 的业务模型，默认并发上限为 6。真实调用需要已有授权。

```powershell
# 冻结候选的旧目录编码 / 新检索编码对照和八组人工原文案例导出
node tools/screenplay-analysis-report.mjs --output artifacts/architecture-acceptance/offline-new

# 将已有 v11/v12 原始回执复制到独立新目录，离线核对原文并编译对照；不调用模型
node tools/replay-screenplay-architecture-baseline.mjs --source-project "D:/path/to/historical-project" --output artifacts/architecture-acceptance/baseline-replay-new

# 一个案例通过后才继续下一个；失败即停止扩展
node tools/verify-screenplay-recall-live.mjs --output artifacts/architecture-acceptance/live-new --cases scar_alias,same_name_different

# 独立完整单集，真实父会话和四个原生子任务
node tools/verify-screenplay-recall-live.mjs --output artifacts/architecture-acceptance/native-new --cases none --native-episode true

# 原误绑原文的独立 people 纠错；严格最多一个真实回合，无自动重试
node tools/verify-screenplay-misbinding-live.mjs --output artifacts/architecture-acceptance/misbinding-new

# 对真实 manifest 中的精确 threadId + turnId 重采用量
node tools/screenplay-analysis-report.mjs --manifest <manifest.json> --sessions <isolated-codex-home/sessions> --output <new-report-directory>
```

输出目录必须新建；已有 `manifest.json` 会拒绝覆盖。真实工具建立独立临时 `CODEX_HOME`、工作目录和 App Server 进程，只复制认证文件以便运行，不输出认证内容。完成时删除认证副本并关闭自身 App Server，保留 session 日志和隔离项目供审计或真实定向修订使用。原应用项目和历史资产不写入。

`replay-screenplay-architecture-baseline.mjs` 从 `--source-project` 复制 `cache/screenplay` 和 `.ka/project.json` 到 `--output/project`，通过工具私有的离线检查直接读取原始候选回执，再检查当前编译结果的完整原文覆盖。它针对既有三集 v11、五集 v12 档案，不依赖当前产品候选读取器支持这些旧协议，也不读取修订指针来替换原始回执。逐集核对四组回执是否齐备、候选数、来源及输入指纹，并按场景边界和 UTF-8 字节逐条核对候选、别称、事实、关系、事件和参与者的原文引用；不补写缺失字段，不迁移协议。保存 `baseline-replay.json`、`frozen-candidates.json` 和同一批冻结候选的编码字节对照；原 schema 标识及哈希原样保留，但不重新验证历史 schema 和历史分区裁决，分区文件仅作为档案列入清单。

源项目与副本文件逐一核对 SHA-256；不跟随符号链接，不注册项目，也不写源项目。输出目录必须独立于源项目且不能互为父子目录，已有 `project` 副本会拒绝覆盖。项目 ID 默认取源目录名，需要时追加 `--project-id <原项目ID>`。这种零模型调用对照只证明原始档案的来源完整性及当前输入可编译，不表示产品运行时兼容旧协议，不能作为新协议下的语义验收或实测速度结果。已有历史报告中的 `currentReaderAcceptsHistoricalReceipts` 保留为当时记录，新报告以 `offlineOriginalReceiptsAndSourcesVerified` 明确本次范围，不回写旧证据。

每轮保留实际输入、原始答卷、持久检查点、模型/推理设置、提示文件指纹、源文件指纹、精确父子身份、语义检查和用量报告。`prepared` 不表示已经派发；没有精确身份不计物理调用。没有 usage 事件表示 unavailable。共享线程按本次拥有的回合做累计差分；原生子日志只有在显式 `subagent_history_start_ordinal` 与父来源一致时才排除复制的父历史。

覆盖请求的 `*-input.json` 保留宿主资料，`*-wire.json` 是与执行端口相同函数生成的模型业务输入。`wireEncoding` 与对应源码指纹记录本地短引用/表格编码版本，`businessInputBytes` 计后者；不包含系统提示和输出 schema，也不冒充实测 token。旧运行的原输入和字节统计保留原编码，不能用当前编码重新计算后覆盖旧记录。

八组原文和 gold 在 `tools/test-fixtures/screenplay-recall-acceptance.mjs`。候选是人工准备资料，召回和消解通过不能替代独立提取验收。`candidate_misbinding` 没有原生提取回执，最多返回 `detection_only`，不能伪造修订成功。`new_counterevidence` 的新运行验证最终反证判断，旧决策依赖失效另由恢复测试验证。完整原生提取的资料可供 `verify-screenplay-candidate-repair-live.mjs` 使用。

`verify-screenplay-misbinding-live.mjs` 对原误绑原文做一笔独立真实人物纠错，使用产品的严格候选 schema、原文定位与逐来源用途处置校验；不写原生候选库，不声称人工坏候选具有旧原生回执。它与真实父会话受控返工是两份分别成立的证据，不拼接为一次完整实跑。该模块的 `auditOwnedNativeWaits()` 只读已有日志，按精确父线程/回合统计真实 `wait_agent` 工具调用，排除提示文字和子日志中的继承副本。

修改人工 gold 时不得回写原运行报告。导出的 `reassessRecallArtifact()` 要求原文和冻结候选完全未变，另存旧预期、新预期、规格依据、原答卷哈希和精确回合，明确 `modelCalls: 0`。这种记录表示人工预期纠正，不表示模型已经修复。若模型语义本身失败，应保留失败、定向修复规则或代码，再以新输出目录验证。

离线 byte 对照只计相同冻结候选实际编码后的 UTF-8 业务输入，不是 token、费用、实测速度或语义精度。人工中长候选压力材料使用互不相关词汇验证输入规模；小案例可能因显式检索来源账而比旧目录更大。真实累计成本必须同时呈现有效调用、重试、未知回执和缓存输入。
