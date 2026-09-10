# 长剧本资产流水线增量验收

日期：2026-09-10。实施基线 `06252d90b52b5e1f1d6d70692fd476d35be5a303`；分支 `codex/long-script-recall-optimization`；独立工作树 `D:/skill/CodeX-Asset-Batch-Tool-architecture`。本轮01–07已完成实施及分层收口；最终全套的一项旧夹具失败与修正后定向通过分别记录。原12张修复票保持done，本轮没有改写原main、4179 APP、原三／五集资料与r3发行包。

**最新范围：开发阶段不需要兼容。** 已按用户后续要求删除本轮新增的旧协议迁移、旧字段回退、旧事实 hydration、混版候选放行及其专用 store 方法。当前候选入口只接受 v13，冻结系列快照必须含本轮检索投影，消解不借更换 basis 自动升级旧协议。当前默认判断只以 `defaultAssessment` 为权威。正常同版本恢复、原文补证、前季已确认资料查询和历史保护继续保留。原始计划中的兼容要求已在规格与 ADR0009 中撤回。

下文证据短路径相对于本工作树的 `artifacts/architecture-acceptance/`。大型运行原文、原回执和日志在本地保留，不纳入 Git；本报告、规格、ADR、任务和复验工具随分支提交。

## 实现范围

| 模块 | 实现及行为 | 主要位置 |
| --- | --- | --- |
| 逐线索覆盖 | 查询、已读／未读范围、必要比较与来源不足分别持久化；普通“未发现关联”不能清除来源不足；解除未决需要有效证据。未完成比较或修订不越过阶段屏障。 | `resolution-coverage.mjs`、`resolution-contracts.mjs` |
| 本地检索 | 名称、明确指向、事实短语、中文二／三元组；人物含群演默认增强；全类别查询本季及同系列全部前季。8/16/32 描述性窗口保留边界同分，明确目标不截断。 | `association-index.mjs`、`resolution-plan.mjs` |
| 双端材料 | 原文、事实限定、反证及资料来源参与裁决。模型覆盖请求使用请求内短引用、表格和重复集合字典；宿主保留完整 ID、位置及查询账。运行入口已采用新编译器，旧目录编码仅用于离线对照。 | `coverage-input.mjs`、`matching-input.mjs`、`screenplay-codex-turn-ports.mjs` |
| 历史资料 | 完整引用闭包、冻结系列和来源身份、前季归档定向补证；按每条事实自身来源季过滤。缺少来源季的资料不进入检索并记录缺口，不自动迁移旧字段。退役视觉只能作为证据。 | `historical-retrieval.mjs`、`historical-repair-context.mjs` |
| 默认形态 | 模型判断与理由经草稿、审核、锁定、Excel、系列库、图库贯通；工作台可选择、清空和撤销。人工选择优先，历史复用只读；无默认不增加全员确认门槛，不从旧默认布尔值回退。 | `default-form.mjs`、`production-review-actions.tsx` 及既有发布链 |
| 局部修订 | 仅重跑受影响的原生分类，父会话复核四组；新反证实际送入子任务。修订不可变、保留旧新映射、每条旧来源用途明确保留／重绑／撤销。同 v13 的 MD 变化明确派生会话；旧协议和混版回执拒绝进入当前修订。 | `episode-candidate-repair.mjs`、`episode-candidate-revisions.mjs`、`episode-repair-sources.mjs` |
| 恢复及预算 | 冻结修订依赖与查询；索引变化重查包括零命中的登记查询，按材料依赖失效旧／新比较组。保留成功结果与失败族，未知原请求先恢复；CURRENT 与外层快照中断可幂等继续。 | `parallel-asset-matching.mjs`、`resolution-requests.mjs`、`merge-candidate-revisions.mjs` |

源码位置相对于 `src/server/screenplay-pipeline/`；两个例外为 `src/server/screenplay-codex-turn-ports.mjs` 和 `src/ui/features/workbench/production-review-actions.tsx`。架构合同见 [ADR 0009](../../docs/adr/0009-local-retrieval-candidate-revisions.md)，它替代 ADR 0008 每页携完整目录的条款；原规格和历史决定仍保留。

N 的含义、四原生子任务、父复核、全项目候选屏障、完整剧情重要性、可编辑 MD、两次显式确认、SDK 路由／装填与独立出图窗口保持原合同。没有引入向量服务、图数据库、新 Agent 框架或整个调度器重写。

## 同一冻结材料的输入对照

三集复制 214 个文件，五集复制 326 个文件；原件和副本在回放前后逐文件 SHA 校验一致。按最新要求，离线工具直接校验旧原始回执与原文，不再依赖当前生产候选 reader 或重新认证旧分区协议。三集 v11 的 433 条引用、五集 v12 的 937 条引用均通过位置与原文校验，8 份原回执 SHA 不变，冻结候选与前次报告逐 JSON 相同。新证据在 `offline-original-three-replay-strict-reader`、`offline-original-five-replay-strict-reader`；早期报告的“当前 reader 可读旧资料”仅保留为当时记录，不代表最终产品兼容承诺。

| 冻结材料 | 候选／事件 | 旧覆盖业务输入 | 新覆盖业务输入 | 减少 | 页数 |
| --- | --- | ---: | ---: | ---: | --- |
| 原三集 | 55／30 | 74,762 bytes | 42,467 bytes | 43.20% | 2 → 1 |
| 原五集 | 91／40 | 159,721 bytes | 139,697 bytes | 12.54% | 4 → 3 |

五集最大新页 47,692 bytes，原 48,000 bytes 请求软目标未变。编译器保留全部候选、事件原文、必要比较对象、命中限定及来源映射；覆盖阶段不重复发送事件的派生摘要，完整剧情与重要性仍保留摘要。零命中及未读范围仍在宿主查询账。材料守恒和编码回环的逐项保存证据另见下述累计编译报告，不能只用不共享词法特征的合成样本判断收益。

证据：`artifacts/architecture-acceptance/original-three-replay/baseline-replay.json`、`original-five-replay/baseline-replay.json`。合成规模材料只验证工程负载，不证明真实长剧本召回。上述数字仅为**覆盖阶段、相同冻结材料的 UTF-8 业务输入**，不等于模型 token、费用或端到端提速比例。

### 覆盖与裁决的累计输入

更完整的对照冻结最终补证来源和原最终题单，分别用纯净基线与新编译器执行一次覆盖及全部既有裁决题编译。三集 29 题、五集 51 题，题目成员和原答卷不变；旧编译器及依赖通过 git show 逐文件核对等同 `06252d9`。

| 最终来源／题单 | 旧覆盖 | 新覆盖 | 旧裁决 | 新裁决 | 旧累计 | 新累计 | 累计下降 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 三集 | 61,089 | 45,551 | 136,330 | 128,927 | 197,419 | 174,478 | 11.62% |
| 五集 | 118,328 | 172,493 | 342,026 | 283,862 | 460,354 | 456,355 | 0.87% |

**五集覆盖输入在这个口径下增加，覆盖＋裁决累计只下降 0.87%。** 新覆盖提供更多可用原文，裁决中去除无关目录抵消了增量。不能用初始候选的覆盖降幅替代该结果，也不能将不同来源状态的两张表相加。

另一个固定全部题目材料及裁决分包的编码隔离对照为三集 232,472 → 174,839 bytes（24.79%）、五集 525,031 → 456,753 bytes（13.00%）；它只解释编码效果，不替代实际新旧编译器分别规划的累计结果。80 道题、所有候选和事件、原有来源绑定、短引用还原以及冻结输入前后哈希全部核对通过。

证据与复验脚本在 `artifacts/architecture-acceptance/cumulative-compiler-final/summary.md`、`report.json`、`compare.mjs`。原历史请求未保存全部 invocation input，三集也没有逐 wave plans，故不能恢复历史所有补证与重试轨迹；离线累计范围不含提取、重要性或历史重试，不能等同端到端模型成本。

最终提交绑定另做一次零模型复验，保存于 `cumulative-compiler-current-c1e5c90-02/`。原报告7项直接编译依赖SHA与当前相同，但扩展40项传递依赖后发现historical-retrieval的去兼容修改，故在新目录重新编译，不仅凭直接依赖一致复用数字。`report.json`的累计表与原报告逐字段相同，`initial-coverage-current-binding.json`的两组初始覆盖对照也逐字段相同；80道题与原文守恒检查全部通过。`current-source-binding.json`保存全部40项依赖的运行前后SHA及Git内容核对，当前源码与原报告、原三/五档案均未改写。该两份冻结快照本身均为空历史库，本次只证明其输入统计适用于最终代码，不替代独立跨季语义验收。没有后缀02的绑定预检因CRLF工作树与LF Git原始哈希口径不同而停止，尚未编译；原记录保留，02同时记录原始及LF规范化哈希。

## 局部真实语义与原生会话

八组固定材料均明确标记人工创作原文／准备候选，包含相似干扰对象。使用已有配置的 `gpt-6-astra / low`，失败后停止扩展并处理对应问题；原失败及重试答卷保留。

| 固定组 | 证据与结论 |
| --- | --- |
| 异名同人 | 找到同身份线索并正确排除干扰。原人工 gold 曾额外要求遮面与露脸必须同视觉；按现行形态规格纠正此过强预期，另存零调用重评，未覆盖原失败报告。 |
| 同名异人 | 同名对象正确分开；最终短引用 wire 再次真实验证通过。 |
| 关系链与否定 | 关系别称进入必要比较，否定条件及干扰被保留。 |
| 同视觉缺描述／明确新视觉 | 连续出现且没有新增描述的同造型可复用；明确制服变化形成不同视觉，同名干扰仍分开。 |
| 新反证 | 真实运行判断最终反证；旧结论失效和受影响组重算由独立工程测试验证。 |
| 来源不足 | 具体原因持续保留，涉及对象保持 pending，没有通过“新建”或泛化无关联解除。 |
| 跨季 | 含隔季、非人物、唯一默认和默认歧义；可确定的历史视觉复用，默认歧义形成具体未决。最终 wire 的同组真实验证通过。 |
| 内部误绑 | 消解正确提出局部返工。另一次真实 people 调用将南门老张、北门老张与老章分开，原出场与来源用途通过严格验证。人工坏候选没有原 native receipt，此结果不伪装为一次完整原生产品返工。 |

独立完整单集真实运行包含 **1 个父会话、4 个原生子任务**，约 78 秒，产生 7 个候选，人物检索线索由提取过程产出。另一个真实原生返工复用这次合法原回执，只执行 people，另外三组原 thread/turn 和答卷保持不变。

原生返工的第一次宿主校验失败源于当前 v13 答卷把引用文本填入引用 ID；唯一且完全相同的文本可由冻结引用表无损恢复。加入严格的唯一精确匹配传输校正后，使用**同一已终态父／people 原始回执**零模型调用重验证，24 条旧来源用途全部处置，发布不可变候选修订。原 1 次失败账、1 次语义轮、原失败答卷及真实父子身份保留；重复继续仍为零模型调用。该校正不迁移旧协议，重复或歧义文本拒绝推断；重验证仅接受有原失败记录的同一终态回执，不允许新执行或伪造身份。

原提取父会话 4 次等待及返工父会话 4 次等待均为 `wait_agent(timeout_ms=60000)`；审计按确切父线程／回合读取日志，排除提示文字和子日志继承副本。

证据目录：`live-native-20260910-01`、`live-remaining-20260910-01`、`live-wire-20260910-01`、`live-scar-20260910-03/gold-reassessment.json`、`live-candidate-repair-20260910-01`、`live-candidate-repair-revalidation-20260910-02`、`live-misbinding-semantic-20260910-01/semantic-reassessment.json`。误绑组原 gold 也曾过强地要求“老章路过”同时作为稳定设定；模型保留了正确出场并明确撤销错误设定用途，依原文／用途分离规格另存零调用重评，7/7 检查通过，原失败不改写。

最终调用及用量汇总见 `artifacts/architecture-acceptance/live-validation-summary-final.json`：**33 个精确 Codex 回合，累计 786,765 tokens**。input 756,063，其中 cached input 300,032；output 30,702，其中 reasoning output 1,586。已包括独立误绑纠正 1 个回合／16,826 tokens、原生返工 2 个回合／96,503 tokens；所有失败和重试均纳入，零调用重评／重验证另列。等待审计见 `native-wait-audit.json`。

统计单位是可核对的 `threadId + turnId`，包含失败、补证和重试。原生父会话可包含多笔底层请求，不把 turn 数冒充供应商 HTTP 调用数。usage 缺失为 unavailable；缓存输入是总输入的子集，不重复相加。初次本地 strict schema 拒绝没有创建模型 turn，单独记录。

| 真实阶段 | 精确回合 | input | cached input（已含于 input） | output | total |
| --- | ---: | ---: | ---: | ---: | ---: |
| 提取父会话 | 1 | 195,244 | 169,344 | 417 | 195,661 |
| 提取四子任务 | 4 | 81,993 | 58,752 | 4,063 | 86,056 |
| 关联覆盖 | 11 | 165,903 | 0 | 9,593 | 175,496 |
| 身份／视觉裁决 | 14 | 205,535 | 0 | 10,688 | 216,223 |
| 局部返工父会话 | 1 | 84,900 | 71,936 | 794 | 85,694 |
| 局部返工 people | 1 | 7,724 | 0 | 3,085 | 10,809 |
| 独立误绑 people | 1 | 14,764 | 0 | 2,062 | 16,826 |

实际裁决显式 retryFeedback 派发 5 次；另有 6 次本地 schema 失败尝试／5 次本地重试，未创建模型回合。可用匹配指标中的额外 contextReads 均为 0，所需原文已在初始资料中，不代表测过额外补证延迟。最终来源不足为 2 组 pending，历史默认歧义每次复验为 1 组；检测尚未完成裁决的案例标 unavailable，不能填 0。

完整单集 manifest 时长 78.143 秒，独立误绑 people 68.832 秒，真实局部返工 405.911 秒；父子有重叠，不把时长相加。不同工作内容和输入规模也不能用来推断局部返工一定比完整提取快。逐运行和逐阶段的起止、用量、重试、pending 见 `cumulative-compiler-final/live-stage-report.json`；本轮没有证明端到端提速。

## 隔离 APP 与工程验证

实际 Edge 浏览器连接隔离 APP `http://127.0.0.1:4189`：10 项 UI 交互通过，包括来源不足理由与双方显示、默认选择保存和重开、真实双页面 CAS 冲突、清空、撤销、历史复用只读、600px 页面与对话框、无浏览器错误。8 项公开 HTTP 检查通过。历史库在验收前后逐字节相同。截图、脚本和具体结果见 `artifacts/architecture-acceptance/ui/acceptance.md`。

4189/PID7060 继续保留供查看原验收场景，收口只读 smoke 的首页和原工作台 GET 均为200，项目和系列目录SHA未变。其早期进程没有重启到最终代码：既有fixture启动脚本每次会创建新项目/系列并开始审核，没有原项目复用模式，因此未为了刷新服务改写验收资料。该实例不作为最终提交加载证明；当前代码验收以随后独立启动的034a3de只读检查为准。具体限制与结果见 `ui/refresh-manifest.json`。

独立锁定发布验收补足两次显式操作和下游消费：新项目、新系列通过 26 次实际公共 HTTP 请求完成审核确认、制作内容保存、锁定确认、幂等重放，以及图库／系列／下游读取；17 项检查通过。实际 XLSX 蓝色常服为“是”、灰雨披为“否”，均保留人工默认理由。未发布草稿编辑没有改变冻结正式 JSON、Excel、图库和系列库；原 UI 项目与原历史库字节不变。证据在 `ui-lock/report.md`、`ui-lock/attempt-04/manifest.json` 和 `ui-lock/attempt-04/actual-xlsx-values.json`。该运行加载 `d7548fe` 的发布代码，没有将后续只读检查冒充再次执行两次确认。

删除兼容路径后，针对最终产品提交 `034a3de` 启动新的隔离服务，并直接读取真实 v13 原生候选、已发布局部修订及上述锁定项目，**13/13 检查通过**。4 次公开 GET 均为 200；工作台、图库、系列使用和下游快照正确，实际 XLSX 的默认列及理由保持一致。原生候选与修订结果逐 JSON 相同，原失败账和保留的三组回执不变，源文／回执目录、正式产物及历史库 SHA 不变。此次 0 模型调用、0 写入 HTTP、0 新项目、0 新确认，服务已关闭。证据在 `ui-lock/final-034a3de-read-02/manifest.json`。前一次只读脚本遗漏本地会话令牌产生的 401 原记录保留，未修改产品鉴权。

定向工程检查覆盖原文位置与引用闭包、来源用途守恒、候选拆分和编号位移、事件／关系重投影、历史来源季、默认形态、只读复用、零命中变化、旧新比较组失效、无关变化零调用、MD／模型变化、共享历史实体、不同预算合组、未知原请求、CURRENT／外层中断及幂等继续。build、typecheck、server imports／syntax、发行规则边界已有通过记录。

| 最终当前协议定向检查 | 结果 | 日志（位于 engineering/） |
| --- | --- | --- |
| 候选、原生执行与修订 | 49/49 | current-candidate-broad.log |
| 消解与恢复合同 | 40/40 | current-resolution-contract-targeted.log |
| 历史、来源与默认形态 | 19/19 | current-history-store-final.log |
| 离线原始档案回放 | 14/14 | offline-original-replay-tests-release-final.log |
| 历史默认参考夹具修正后复验 | 4/4 | current-formal-reference-followup.log |
| 发行与软件控制边界 | 17/17 | packaging-software-control-current-contract-final.log |
| 类型检查 | 通过 | typecheck-current-contract-final.log |
| Server 语法及 imports | 690模块语法及服务导入通过 | server-current-contract-final.log |
| 版本一致性 | 2.0.0 通过 | version-current-contract-final.log |
| 构建 | 通过；保留现有超过500KB的chunk提示 | build-current-contract-final.log |

这些定向测试存在覆盖重合，不相加成一份独立全套统计。当前产品源码固定在034a3de；后续c1e5c90只修正历史默认参考测试夹具，将其改用当前defaultAssessment，并增加“仅旧布尔值不能成为默认”的负例，产品源码未变。

第一次全套 Node 与实现修改有时间重叠，发现默认投影遗漏以及旧 fixture 未提供 v13 字段、旧“3 次”重试断言等问题；还出现旧子进程 fixture 忽略失败消息及旧并发屏障导致挂起。只终止已核对身份的挂起测试子进程以让全套 runner 收尾，未操作 APP。首轮统计 2,792 项，2,757 通过、31 失败、4 跳过，约 49 分钟，exit 1；该次不能视为完整执行了全部测试文件。原日志 `engineering/node-full.log` 和修复说明保留，不把定向通过写成第一次全套全绿。

监督器独立诊断运行随后正常结束：124 项，114 通过、10 失败；10 项均在加载该文件后完成修正并另有定向通过记录，详见 `engineering/supervisor-process-followup.md`。9:14 启动的下一次全套在 9:22 主动中止：新增的实际锁定／Excel 检查发现默认列仍读旧 `identity.isDefault`，必须先补齐下游投影再统一验收。只终止已核验的测试进程树，原 APP 和隔离 APP 保持运行。该中止日志为 `engineering/node-full-final.log`，exit -1，不能算完整通过。

9:27 的后续完整运行在用户提出“开发阶段不需要兼容”后中止，以便收敛协议；日志 `engineering/node-full-verified.log` 及 exit -1 保留。完成协议清理后，49 项候选／原生流程、40 项消解、19 项历史／默认及 14 项离线档案检查通过。

**最终完整 Node 套件自然结束：2,893项，2,888通过、1失败、4跳过、0取消，耗时1,728,696.5283ms（28分48.697秒），exit 1。** 使用原有 `node tools/run-node-tests.mjs --test-reporter=spec`，未缩减文件或提高并发，最终运行没有人工终止测试进程。4项跳过为1项POSIX测试和3项当前Windows环境不允许创建symlink的测试。日志 `engineering/node-full-current-contract.log`、结束记录 `engineering/node-full-current-contract-exit.json` 原样保留。

唯一失败为 `tests/formal-production-reference.test.mjs:19` 的旧测试夹具只提供 `isDefault:true`。该文件在完整运行加载后被修正为当前 `defaultAssessment`，并增加旧布尔值不能自动复用的负例；提交c1e5c90，独立重跑4/4通过，见 `engineering/current-formal-reference-followup.log`。这次完整运行本身不是全绿，没有为纯夹具修改再启动一轮全套，也没有给产品恢复兼容回退。

全套启动于产品提交034a3de。对 `engineering/current-contract-suite-source-proof.json` 中1,342项源码、规则、工具及测试逐文件复核，唯一变化是上述测试夹具；全部产品/规则/工具文件保持启动时字节。最终核对、完整统计及定向修正关联见 `engineering/current-contract-source-audit.json`。工程问题已修正并针对性验证，本轮没有以定向结果改写历史全套失败。

## 低成本复验入口与回滚

见 [工具说明](../../tools/SCREENPLAY-RECALL-ACCEPTANCE.md)。`screenplay-analysis-report.mjs`、`replay-screenplay-architecture-baseline.mjs` 为零模型调用；真实困难案例、完整原生单集、原生局部返工使用独立输出目录，原输入和失败记录不覆盖。

每次更改先按受影响模块运行工程检查，复用已冻结候选和原回执。只有新 MD／协议／资料影响的语义阶段才在隔离项目定向调用；没有真实远集原文的人工样本不能宣称远集业务验收通过。

按阶段提交代码与规格。回滚代码或本次未发布运行指针，保留不可变原回执、候选修订及历史资料；已发布正式资料和冻结出图批次不会因新索引／规则重写。未进行主分支合并、安装升级或 r3 重打包。

主要提交：68dbe5f（规格/ADR）、ccfe36d（历史/默认）、9ca4205（原生局部修订）、1818c07（检索/消解/恢复）、bde6290（低成本采证工具）、8c7b00d及f919b79（原生监督器回归）、d7548fe（实际Excel默认发布）、034a3de（按用户决定删除本轮兼容路径）、c1e5c90（当前默认合同测试夹具）。中间7bfa190的旧历史hydration已被034a3de明确撤回，最终功能以当前规格为准，不把中间实现当成保留合同。

收口只读检查时，原 main 提交仍为 `06252d9`，原 APP PID31748 仍在运行。原目录出现运行锁／项目删除等其他未提交改动，本轮没有修改、清理、暂存或回退这些文件，不能将原目录描述为“当前干净”。原目录状态和应用进程快照见 `engineering/original-worktree-preservation.json`；本轮代码及提交均在独立架构工作树。

临时锁定验收服务4190在核对命令、PID及创建时间后关闭，验收产物不动；4191只读服务亦已自行关闭。原4179和隔离演示4189继续运行。服务清理记录见 `ui-lock/service-cleanup.json`。

## 尚未证明的业务指标

固定案例支持本轮必要比较、判断正确性、原文守恒、局部返工、恢复与跨季复用的结论；冻结材料支持覆盖输入减少。**完整长剧本端到端提速比例、总体漏召回率、人工复核降幅仍待一次真实业务运行采证**。不从历史五集 18 分 36.854 秒、人工案例或合成规模外推这些指标。
