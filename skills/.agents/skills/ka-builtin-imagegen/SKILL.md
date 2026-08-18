---
name: ka-builtin-imagegen
description: 在 Codex App 中调度或执行 KA Asset Batch 的内置 ImageGen 队列及独立图片返修队列。调度模式为一个软件项目新建或复用独立的用户可见任务，不依赖任何外部 Codex 项目；执行模式逐项领取普通出图或返修任务，生成 PNG 并回写可恢复进度。不用于 SDK、CLI 或 API 出图。
---

# KA 内置 ImageGen 执行器

只在 Codex Desktop 或其他确实暴露内置 `image_gen` 工具的用户可见任务中执行。Codex SDK、Codex CLI、Node sidecar 和 .NET Bridge 都不得代替该工具。

## 模式判定

本 Skill 只有以下四种模式，先根据交接文本中的明确标记选择，禁止自行切换：

- `dispatch`：当前任务只是启动器。读取 Codex App 任务列表，为交接单中的一个软件项目新建或复用 projectless 主出图任务。不得领取队列，不得调用 `image_gen`。
- `worker`：当前任务是一个软件项目的长期主出图任务。只处理交接单锁定的项目根，可连续处理该项目后续批次。不得再创建另一个主出图任务。
- `retry-worker`：只处理交接单锁定的一个重复生成 Key，完成或失败后停止。不得调度其他项目或其他 Key。
- `revision-worker`：只处理交接单锁定的一个软件项目及一个 `rev-batch-` 批次。逐项编辑已选源图并写入不可覆盖的新版本；不得领取普通出图队列，也不得替换正式输出图。

缺少模式、唯一项目根、软件脚本根或软件项目编号时立即停止；软件脚本根必须是交接单给出的项目外绝对目录，不得使用或寻找项目内 `scripts/`。普通 `worker` 还必须有合法的 `execution-[a-f0-9]{32}` 执行会话编号。不得扫描目录猜测项目、脚本根或会话。

## 调度模式

只有用户在软件中明确发起出图后，由桌面派发器提交、且明确写出 `模式：dispatch` 与新建或复用任务授权的交接文本才能执行。按以下顺序操作：

1. 完整保留交接文本中的 `KA_IMAGEGEN_WORKER_PAYLOAD`，不得改写项目编号、执行会话编号、项目根、软件脚本根、Skill 路径、任务标题、独立任务目录名或安全约束。
2. 使用 Codex App 的任务列表能力查找标题与交接文本完全相同、且 backing kind 为 projectless、独立任务目录名也完全相同的主出图任务。零个候选才可新建；一个候选则复用；多个候选必须停止并请用户处理重复任务。不得复用同名的 Codex 项目任务。
3. 复用时，通过向现有任务发送消息的能力原样发送 `KA_IMAGEGEN_WORKER_PAYLOAD`。新建时，通过新建任务能力创建 `{ type: "projectless", directoryName: <交接单中的独立任务目录名> }` 任务，并把该 Payload 作为初始指令。不得先读取或注册 Codex 项目，不得创建 worktree，也不得把任务建到任何外部项目。
4. 新任务创建成功后，将标题设置为交接文本指定的精确标题并固定在任务列表；复用时保持原任务。随后切换到该任务。创建、发送或切换失败时报告失败，不得在调度任务中退回执行出图。

原生服务在生成交接单前会原子建立唯一的外层 `cache/.pipeline.execution.lock`，用于阻止同项目流水线重复启动。调度任务自身绝不能调用 `image_gen`、`get_next_image_job.mjs` 或 `update_image_progress.mjs`，也不能手工创建、删除或修改任何流水线锁。Codex App 未提供任务列表、新建任务或发送消息能力时，自动派发必须报告失败；完整 Worker Payload 仅作为剪贴板人工恢复内容，不得把人工粘贴描述为正常流程。

## 强制前置

- `worker`、`retry-worker` 和 `revision-worker` 只接受原生 Bridge 校验后交付的一个项目根。剧本、`cache`、`输出`、队列和锁均必须在该项目内。
- 所有固定命令只能从交接单中的软件脚本根执行；每次调用 `node.ps1` 都必须显式携带 `-ProjectRoot <项目根>`。项目目录不保存脚本副本，不得把相对 `scripts/...` 当作执行入口。
- 普通 `worker` 的执行会话编号必须与外层 `cache/screenplay/.runtime/locks/execution.json` 一致；只有固定领取和终态脚本可以接管、续租或完成该会话。项目流水线锁与出图进度仍只能由固定 worker 脚本管理。
- 普通出图队列未绑定当前正式资产校验回执、返修队列未建立、内置批次未确认、指纹过期或其他后端正在运行时，立即停止，不自动修改队列。
- 完整读取 [asset-type-rules.md](references/asset-type-rules.md) 和 [builtin-prompt-field-contract.md](references/builtin-prompt-field-contract.md) 一次。
- 不整体加载队列，不一次读取全部 Prompt，不提前 claim 下一项。

## 单项循环

1. 在项目根运行固定领取脚本：

   `powershell -NoProfile -ExecutionPolicy Bypass -File "<软件脚本根>/commands/node.ps1" -ProjectRoot "<项目根>" "<软件脚本根>/pipeline/get_next_image_job.mjs" "<项目根>" --execution-id <执行会话编号>`

   定向任务时只可由交付信息再附加 `--only-key <精确 Key>`；恢复该定向已领取项时必须同时附加 `--only-key <精确 Key> --resume`。固定脚本会拒绝锁 Key 与指定 Key 不一致的恢复；非定向恢复只附加 `--resume`。
2. 领取结果 `done=true` 时停止，此时固定脚本已完成外层执行会话。否则只使用返回的单项 `productionNotes`、`promptSpec`、`referenceImages`、输出路径、指纹、`executionId`、`resumePhase`、可选的 `promptEvidence` 与 `workerReceipt`。返回的 `executionId` 必须与交接单一致；领取和 `--resume` 都必须返回同一个 claim 的 nonce-bound `workerReceipt`。新领取项必须同时返回 `promptEvidence.version=1`；升级前已经活动且不含该字段的旧 claim 按旧协议完成，不补录历史证据。
3. 以 `promptSpec.promptText` 和 `promptSpec.fields` 为用户确认后的唯一基础模板。`promptSpec.agentPlaceholderContract` 必须存在且 `version=1`；缺失、版本不同、条目字段不存在、同一 occurrence 对不上或 marker 与字段原文不一致时立即失败，不调用 `image_gen`。
4. 只处理 `agentPlaceholderContract.items` 明确列出的占位符。`mode=field` 时用判断结果替换该字段的完整值；`mode=inline` 时只替换该条目的精确 marker。判断只使用该条目的 instruction、当前资产完整制作说明及允许读取的参考图；没有原文依据时替换为空，不新增剧情事实。
5. 未列入清单的字段值全部视为用户固定内容，即使为空也不得补写、润色或重算；禁止改名、新增、删除或重排字段，禁止改用队列中的 API Prompt。完成替换后必须确认清单中的每个 marker 都已移除，且没有清单外字段发生变化；任何 Agent 占位符都不得发送给 `image_gen`。
6. 先读取 `promptSpec.customFieldLabels`。它是当前用户确认批次声明的自定义字段白名单，必须是唯一来源；不得根据字段值、资产类型、空值或字段名自行猜测白名单。将 `promptSpec.fields` 与该白名单拆分核对：
   - 无参考图时确认 `routeMode=default`、`referenceMode=none`、基础字段为 11 个且不含 `Input images`；最终字段总数必须是 `11 + promptSpec.customFieldLabels.length`。
   - 有参考图时确认 `routeMode=reference`、基础字段为 12 个且包含 `Input images`；最终字段总数必须是 `12 + promptSpec.customFieldLabels.length`，并按原顺序将所有绝对路径传给 `referenced_image_paths`。
   - 自定义字段只能使用 `promptSpec.customFieldLabels` 中逐字匹配的标签；它们可以按用户已确认的字段顺序出现在基础字段之间，但不能改名、重复、删除、重排或新增。无参考图任务出现 15 个字段时，只有在白名单恰好包含 4 个自定义字段且其余 11 个基础字段完整时才通过；不能再用“固定 11 字段”直接拒绝。
7. 完成所有占位符替换后的最终 Prompt，才是实际发送给 `image_gen` 的 `usedPrompt`。调用工具前必须使用下面的固定操作模板，不得自行换一种说法：

   ````text
   禁止改写以下任何文本，使用 image_gen 生成：
   ```text
   <发送的字段>
   ```
   ````

   `<发送的字段>` 必须逐字替换为完整 `usedPrompt`，保留全部字段、顺序、换行与尾随空格。模板首行和 Markdown 代码围栏只用于约束 Worker 的工具调用，不属于图片 Prompt；实际传给 `image_gen` 的 `prompt` 参数只能是代码块内部的完整 `usedPrompt`，不得包含模板首行、代码围栏或任何其他前后缀。按 `job.resumePhase` 执行：
   - `generate`：每个队列 Key 的本次尝试只调用一次内置 `image_gen`。调用成功后，必须先用工具结果中的生成缓存 PNG 绝对路径调用固定证据脚本，再把同一 PNG 放到精确输出路径：`powershell -NoProfile -ExecutionPolicy Bypass -File "<软件脚本根>/commands/node.ps1" -ProjectRoot "<项目根>" "<软件脚本根>/pipeline/record_imagegen_prompt_evidence.mjs" "<项目根>" generation <job.key> <ImageGen返回图片路径>`。证据脚本只接受路径，不得把 Prompt 放进命令；它会从同会话、同 call_id 的 `image_generation_end.payload.revised_prompt` 取实际提示词并绑定 PNG sha256。脚本失败时不得写 completed receipt。
   - `restore_output`：不得再次调用 `image_gen`。只可把 `job.generatedImagePath` 指向的既有 PNG 复制到精确输出路径；不得使用其他图片。`workerReceiptReady=false` 时随后补写 completed receipt；为 true 时保留现有 receipt，直接回写终态。
   - `write_evidence`：不得再次调用 `image_gen`。只可用当前任务仍可确认的 ImageGen 返回缓存 PNG 路径调用上述固定证据脚本；若路径无法确认，停止并报告，禁止按时间顺序猜测事件。`workerReceiptReady=false` 时随后补写 completed receipt；为 true 时直接回写终态。
   - `write_receipt`：输出和实际提示词证据已存在但 receipt 尚未提交，不得再次调用 `image_gen`；只可补写实际调用时逐字使用的最终提交 Prompt。若无法从当前任务上下文确定提交 Prompt，停止并报告，禁止猜测。
   - `finalize`：输出和 worker receipt 已就绪，不得再次调用 `image_gen`；直接按 receipt 状态回写终态。
8. Worker receipt 只能写到 `job.workerReceipt.path` 这个固定项目内路径。completed JSON 必须严格为：

   `{"version":1,"kind":"image-generation-worker-receipt","nonce":"<job.workerReceipt.nonce>","key":"<job.key>","status":"completed","outputPath":"<job.outputPath 的项目相对 POSIX 路径>","usedPrompt":"<实际传给 image_gen 的逐字最终 Prompt>","error":""}`

   `version`、`kind`、`nonce`、`key` 和相对 `outputPath` 必须逐字采用领取结果。`usedPrompt` 保留实际 Prompt 的完整内容、换行与尾随空格，不得改用 `promptSpec.promptText`、API Prompt、摘要或重构文本。先在同一目录创建临时 JSON 文件、完整写入并同步后再原子改名到固定路径；禁止把 Prompt 放入 shell 参数、环境变量、日志或终态命令。
9. `image_gen` 失败时不得伪造图片或 exact Prompt。写 failed receipt：`usedPrompt` 必须为空，`error` 为不超过 2000 字符的具体错误。若任何必需参考图无法被图像查看工具读取或解码，`error` 必须以 `FATAL_REFERENCE_DECODE:` 开头并包含文件名；随后仍只调用一次固定终态脚本。该回写会自动释放整轮执行会话，当前 Worker 必须立即停止，禁止领取下一项。其他失败才可按正常规则继续。终态命令不携带 Prompt、输出路径或错误正文：

   `powershell -NoProfile -ExecutionPolicy Bypass -File "<软件脚本根>/commands/node.ps1" -ProjectRoot "<项目根>" "<软件脚本根>/pipeline/update_image_progress.mjs" "<项目根>" <job.key> <completed|failed> --execution-id <job.executionId>`

completed 回写会校验 nonce、Key、路径、PNG、输入指纹、锁令牌，并校验实际提示词证据的会话、call_id 与 PNG sha256；图库 `usedPrompt` 必须取证据中的 `image_generation_end.payload.revised_prompt`，不得取 worker receipt 中的提交 Prompt。随后按 `backend + assetKey + PNG sha256 + 稳定生成事件身份` 生成 imageId；内置流程以已持久化的 worker receipt nonce 作为事件身份，API 流程以提交前已持久化的 requestId 作为事件身份，因此同一事件崩溃重试复用同一版本，不同生成事件即使得到相同 PNG 也保留为独立版本。随后先把 PNG 原子安装为 `state/gallery/blobs/<sha256 前两位>/<sha256>.png` 的不可变独立副本，再不可变写入 v2 `state/gallery/receipts/<imageId>.json`。正式输出只是交付副本，后续移动、覆盖或删除不得影响图库版本。收据来源为 `builtin/generation`、父版本为空、状态为 `current`、Prompt 来源为 `exact`，包含 sha256、size、width、height。blob 与图库收据成功后才写终态并释放锁，最后自动清理 worker receipt 和提示词证据。
10. 一项终态回写完成后才能领取下一项。用户要求暂停时立即停止新领取。

## 重试与新任务

同一 Key 的第二次或后续独立生成必须在新的用户可见 Codex 任务中执行。若用户要求重做，或领取结果显示 `attempts > 1`：

- 当前任务不得再调用 `image_gen`。
- 使用产品提供的新建可见任务能力创建 `retry-worker`，移交项目根、同一个执行会话编号、Key、资产名、输出目标、Prompt 指纹、参考图和 `--only-key`/`--resume` 要求。重试任务必须把该会话编号继续传给固定脚本，不得进入 `dispatch`，也不得创建新的主出图任务。
- 移交中不包含任何密码、令牌或 API 凭据。
- 无法新建可见任务时停止并请用户手动新建，禁止退回当前任务重试。

## 图片返修与衍生 Worker

只有交接文本明确写出 `模式：revision-worker`、唯一项目根和严格的 `rev-batch-[a-f0-9]{32}` 批次 ID 时才进入本节。返修队列与普通出图队列、普通出图进度完全独立；禁止读取或修改 `cache/screenplay/出图/队列.json`、`cache/screenplay/出图/进度.json`，禁止调用普通 `get_next_image_job.mjs`、`update_image_progress.mjs`。项目级 `cache/screenplay/.runtime/locks/pipeline.json` 由返修脚本管理，不得手工创建、覆盖或删除。

### 返修与衍生单项循环

1. 在项目根运行固定领取脚本，每次只领取一项：

   `powershell -NoProfile -ExecutionPolicy Bypass -File "<软件脚本根>/commands/node.ps1" -ProjectRoot "<项目根>" "<软件脚本根>/pipeline/get_next_image_revision_job.mjs" "<项目根>" --batch-id <精确 batchId>`

   已有 claim 或任务中断时只能追加 `--resume`。`done=true` 时本批次停止；锁被其他流水线占用时停止等待，不得绕过锁。
2. 只使用 `job.sourceImage`、`job.effectivePrompt`、`job.outputPath`、可选的 `job.promptEvidence` 和 `job.workerReceipt`。新领取项必须包含 `promptEvidence.version=1`；升级前已经活动且不含该字段的旧 claim 按旧协议完成，不补录历史证据。确认 `job.referenced_image_paths` 恰好为 `[job.sourceImage]`；禁止加入风格图、其他资产图或任何第二张参考图。
3. `job.effectivePrompt` 是实际发送给 `image_gen` 的完整且唯一 Prompt。不得润色、缩写、续写、添加系统前后缀或替换其中的原始提示词与任务要求。`job.operation="revision"` 时它是局部返修约束；`job.operation="derivation"` 时它是固定衍生预设的完整生成约束，必须按其中的构图变化执行。不得把衍生任务误当成局部返修，也不得自行改写预设。
4. 按 `job.resumePhase` 执行：
   - `generate`：调用一次 `image_gen`，`referenced_image_paths` 只传 `[job.sourceImage]`；成功后先运行 `powershell -NoProfile -ExecutionPolicy Bypass -File "<软件脚本根>/commands/node.ps1" -ProjectRoot "<项目根>" "<软件脚本根>/pipeline/record_imagegen_prompt_evidence.mjs" "<项目根>" revision <job.imageId> <ImageGen返回图片路径>`，再将同一有效 PNG 保存到精确的 `job.outputPath`。固定脚本只接收路径，不接收 Prompt；失败时不得写 completed receipt。
   - `restore_output`：不得再次调用 `image_gen`；只可把 `job.generatedImagePath` 指向的既有 PNG 复制到 `job.outputPath`。`workerReceiptReady=false` 时随后补写 completed receipt；为 true 时直接回写终态。
   - `write_evidence`：不得再次调用 `image_gen`；只可从当前任务上下文确认原 ImageGen 返回路径并调用固定证据脚本，不能确认时停止，禁止猜测。`workerReceiptReady=false` 时随后补写 completed receipt；为 true 时直接回写终态。
   - `write_receipt`：输出和实际提示词证据已存在但 receipt 尚未提交，不得再次调用 `image_gen`；直接补写 completed worker receipt。
   - `finalize`：输出和 worker receipt 已就绪，不得再次调用 `image_gen`；直接按 receipt 的 `status` 回写终态。
5. Worker receipt 只能写到 `job.workerReceipt.path` 这个固定项目内路径。JSON 必须严格使用领取结果中的 `version`、`nonce`、`imageId` 和相对 `outputPath`，不得另选路径。completed 形状为：

   `{"version":1,"kind":"image-revision-worker-receipt","nonce":"<原值>","imageId":"<原值>","status":"completed","outputPath":"<job.outputRelativePath>","usedPrompt":"<逐字等于 job.effectivePrompt>","error":""}`

   `usedPrompt` 必须是实际传给 `image_gen` 的逐字精确 Prompt。使用文件写入能力在同一目录先写临时文件再原子改名；禁止把长 Prompt 放入 shell 参数、环境变量或终态更新命令。nonce、状态、路径、Prompt 或多余字段不匹配都会被拒绝。
6. `image_gen` 失败时不得伪造图片。写 failed receipt：`usedPrompt` 必须为空，`error` 为不超过 2000 字符的具体错误；随后调用同一终态脚本。无论成功失败，命令都不携带 Prompt 或错误正文：

   `powershell -NoProfile -ExecutionPolicy Bypass -File "<软件脚本根>/commands/node.ps1" -ProjectRoot "<项目根>" "<软件脚本根>/pipeline/update_image_revision_progress.mjs" "<项目根>" <job.imageId> <completed|failed>`

7. completed 回写会再次校验项目根身份、源图 sha256/size、不可覆盖输出、PNG 完整性及宽高，并校验实际提示词证据与 claim nonce、imageId、输出 PNG sha256 完全一致；图库 `usedPrompt` 保存 `image_generation_end.payload.revised_prompt`，worker receipt 中的 `effectivePrompt` 只用于证明提交内容未被擅改。随后先把新 PNG 原子安装为 `state/gallery/blobs/<sha256 前两位>/<sha256>.png` 的不可变独立副本，再原子写入 v2 `state/gallery/receipts/<imageId>.json`，状态为 `pending_review`。不得写入、替换或删除 `job.sourceImage` 指向的旧 blob。failed 回写会清理精确目标处的无效残片。终态成功后 worker receipt 和提示词证据会自动删除，才能领取下一项。
8. 同一图片最多尝试两次且同一项目同时最多一个返修或普通出图任务。第二次仍失败后视为本批次终态失败；禁止手工重置 attempts、复制 imageId、改写队列或进行第三次生成。

返修与衍生输出固定为 `输出/资产图/返修/<资产类型>/<资产ID>/<imageId>.png`。原图和既有版本永不覆盖；新版本进入待审核状态，不自动成为图库当前版本，也不替换 `输出/资产图/<类型>/<ID>_<名称>.png`。`job.outputPurpose="turnaround"` 的三视图属于角色主图的衍生产物，必须保留其用途，不得将其提升为角色主图。

## 完成条件

普通 worker 只有领取脚本返回队列完成或额度到达，且没有待回写的已领取任务时，才报告本轮结束。`revision-worker` 只有指定批次返回 `done=true` 且没有待回写 claim 时，才报告该返修批次结束。
