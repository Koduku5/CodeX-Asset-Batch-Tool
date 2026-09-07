# 完整回归失败修复

用户在任务 02 完成后要求继续修复剩余失败。范围为 t02 完整 Node 日志中的失败及复验中新出现的相关问题；保留所有已有工作，不提交，不增加后续产品功能。

基线：`baseline/` 保存本轮开始时 1204 份源码、测试和相关配置；原完整回归 2576 通过、53 失败、4 跳过。所有修复逐项建立红测试，逐模块审查。

## Gate 1：图库崩溃恢复及历史别名测试

- 决策：Local Fix / Local Fix Only。
- 证据：三个选择性测试稳定失败，见 gallery-audit.md；两个 fixture 未显式生成所需历史别名，一个恢复路径漏掉自定义旧编号的精确别名。
- 合同：被正式回执精确覆盖的历史别名不得作为另一图片组再次写入；外部替换文件的所有权仍不得被图库声称。历史删除／清理测试明确建立旧状态并保留全部断言。
- 文件：gallery-service.mjs、gallery-group-lifecycle.test.mjs、gallery-trash-identity-regressions.test.mjs，各行为独立小修，总目标少于 40 行。
- 禁止：放宽 stable-output-paths、回执校验、文件身份检查，修改用户图片或迁移实际项目。
- 验证：原三项选择性测试；最终全套图库及 Node 回归。
- 回退：仅撤销对照 baseline 的本轮差异，保留任务 01/02 及其他已有修改。

## 后续 Gate

- Windows 测试：核对磁盘配置依赖，优先建立确定性的同文件创建时间变化场景，保留身份、字节及恢复断言。
- 并发锁：加压取得实际错误码和可重复信号，定位后才改生产代码。
- 世界观：只读诊断确认失败层，保持正式身份封存及完成终态门槛。
- 架构：Staged Refactor，每次仅提取一个自然模块边界；外部行为、API、持久格式不变，不提高测试上限。默认每阶段 2–3 文件、200 行；确需更大的连贯函数移动时记录阶段预算及理由。禁止通过压缩空行规避限制，不重写。

## Gate 2：Windows 创建时间测试

- Local Fix Only：两个测试和共用 Windows creation-time 辅助模块。目标少于 60 行。
- 原测试依赖磁盘自动 tunneling；改用真实 Windows File.SetCreationTimeUtc，保留同文件 inode、变化的 birthtime、内容字节及恢复行为断言。
- 不改生产文件身份校验。owned-removal 场景仅在 acquisition 故障注入点重现 rename 后元数据采集，不跳过 journal 重放。
- 两个原失败用例均通过：windows-after.log。

## Gate 3：目标锁进程检查

- Local Fix：lock-protocol.mjs 单模块约 25 行；另补公共边界测试。
- 红证据：真实压力复现成功者 RELEASE_UNCERTAIN；只读 Promise gate 探针确认目标 owner 分类持有 mutation guard，使合法 release 等待。原始 t02 全套也有三个并发失败。
- 修复：目标 owner 在 guard 外分类。guard 内只消费 token、协议、lease、host、PID、startTime 全部匹配的 stale 判断；未知／变更身份保持 busy。mutation guard 自身协议、业务 release 异常及超时均不变。
- 原 16 项锁测试通过。相同压力配置 5 轮、每轮 4 组通过（concurrency-after.log 和 concurrency-round-*.json）。注意压力脚本复验覆盖了首轮诊断 JSON；该文件现在是绿证据，不能再把它当红日志引用。

## Gate 4：世界观 fixture

- Local Fix Only：screenplay-world-overview.test.mjs 一文件约 40 行。
- 现代提取协议输出 entities / narrativeEvents，并由 identityCandidateId 等字段表达合并身份。旧 candidates fixture 导致提取失败，实际未进入世界观测试路径。
- 结果未知测试增加一项真实候选，避免空输入直接通过确定性合并、根本不调用远端。原断言全部保留，生产封存、终态门槛不变。
- 初轮 40 通过、1 失败；剩余结果未知场景现已通过，最终整组正在复验。

## Gate 5：分阶段架构提取

- 清单：extraction-stages.json（12 个纯声明阶段）、extraction-factories.json（5 个闭包依赖阶段）、extract-other.mjs（路由、overview 校验及 UI 分区）、extract-python.py（2 个 Python 阶段）、extract-workspace.mjs、use-workbench-navigation.ts。
- 每阶段保留原公开入口、错误、持久格式及原函数体；工厂显式接收闭包依赖。协议 token、React Context 及 application adapters 仅保留一个实例。
- 默认 200 行预算按阶段计算移动的新增和删除；完整的 codex-turn-contracts、app-server-input 和 Python stage barrier 提取各按最多 350 行预算审查，以免拆断同一校验职责。series 路由提取完整三个相邻分支，预算 260 行。UI 单文件移动使用 git diff rename 统计，同时保留兼容门面，不按整仓新增文件规模宣称小补丁。
- 只读审查确认 17 个清单模块无自由变量遗漏，AST 声明与 baseline 相等，公开导出不变，无反向依赖原入口。共享资产初始化定向测试发现 bare this 参数未改名，已修正 workspace 参数并重跑。
- 架构原 5 个失败全部修复，10 项通过，测试阈值原样保留；类型检查、构建、完整 Python 328 项通过。
- 最终工作区全量 scope 检查保留已有 tracked/untracked 改动，不能用其全部差异冒充本轮范围；本轮另对照 baseline 列明差异，不提交。

## Gate 6：迁移后的结构测试读取位置

- 第一轮完整 Node 为 2629 通过、2 失败、4 跳过；原 53 个失败均消除。仅 react-desktop-layout 的两个源码结构测试仍只读旧 workbench 路径。
- Local Fix Only：单测试文件，不足 10 行。组合读取纳入新的 application-adapters 和 navigation 模块；实例断言改读新模块，并增加旧 facade 只能转导出的断言。原 UI/布局/控制器断言保留。
- UI、架构及新增锁联合 37 项全部通过（ui-final-after.log）。随后启动完整 Node 最终复验，包含新增六项锁测试。
- 最终完整 Node 已结束：2641 项，2637 通过、0 失败、4 跳过，退出码 0。全部 Gate 已完成验证；结果见 validation.md。
