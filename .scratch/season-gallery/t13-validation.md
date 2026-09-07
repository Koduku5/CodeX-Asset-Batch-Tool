# Ticket 13 联合验收记录

日期：2026-09-07。实施基线 `a65a5d0`。代码分批提交：`117d016`（停止旧临时主图写入）、`272707f`（沿用冻结路径恢复旧接图）、`f9cb79b`（参考图扫描与正式完成度）。本记录区分服务回归、网页操作和真实图片质量；受控 PNG 回执不作为图像质量证据。

## 本轮结果与限制

已删除跨季临时主图复制和自动通用返修派发。待参考的新造型留给独立衍生入口；普通队列和重建队列不派发这些对象。旧临时图仍能读，但不能采用、计入完成度或在再次扫描时变成新的历史导入主图。旧接图中断意图继续使用已冻结的路径与图片 ID，新接图使用实体／造型目录。

定向回归：`t13-series.log` 9/9，`t13-upgrade-replay.log` 2/2，`t13-reference-check.log` 2/2，`t13-queue-check.log` 1/1，`t13-completion.log` 3/3，`t13-completion-binding.log` 15/15；类型检查通过。日志是当时文件集的执行结果，重叠用例不累计为独立覆盖数量。

全量 Node 已执行完毕：2688 项，2682 通过、2 项测试清理失败、4 项平台跳过。两处失败修复后相关单文件 85/85，故本轮发现的问题均已有复测证据；原 `npm run check` 的退出码仍为 1，不记为一次全绿运行。Python、桌面构建和最终类型检查／前端构建分别通过。详细日志及失败闭环见文末，本轮不在每次提交和合并后重复跑全量。

## 网页与磁盘实测

可见工作台：`http://127.0.0.1:4173/`。隔离项目 `project-d113885714c2`，名称“季级图库验收样例”，不使用用户已有生产项目。

1. 原始人工表由真实外部资产表登记服务导入（CLI 调用领域服务，未通过网页文件选择器）。表内“林舟（常服）”“林舟（白色礼服）”自动成为一个实体下两个正式造型；源表含标题行，表头位于第二行。
2. 在网页查看转换计划并确认第一季转换，显示两项 `S00 → S01` 映射。原表 SHA-256 `1518089fba8943984c2b84e0412e386dadc1bb26530f4bb9c38a7de3ea8a13a7` 保持不变；新表 `输出/第1季资产表/01-季级图库人工验收表-S01.xlsx` 已核对仅资产编号列变化，其他单元格相同。
3. 网页保存配置并开始首批，真实内置批次 `builtin-run-d909897798034f749ae53e730f9cc7a2` 未能完成：浏览器开发模式没有可用的 Codex App Server 分类运行时。已通过网页取消并确认收尾，未保留自动重试任务。该次网页出图记录为**失败（环境依赖）**。
4. 取消后，在隔离项目归档该批配置，并通过正式建队脚本准备两条新任务。核对人工生产说明、`S01` 编号及实体／造型目录；没有伪造成功任务。此步骤为 CLI 建队验证，不是网页出图完成。
5. 独立真实 ImageGen 样例见下文。两张图片通过真实 `gallery.importExternalImage` 服务绑定到样例项目的两个正式造型，后端记录为外部导入，不登记为工作台生成。记录见 `quality/import-evidence.json`，脚本 `show-quality-samples.mjs`。
6. 网页图库默认关闭收纳，首页平铺“林舟·常服”“林舟·白色礼服”；开启收纳后显示一个“林舟”主体、两个造型，再打开主体能分别进入两套造型。未确认基础形态时显示具体原因。工作台采用图片进度从 0/2 更新为 2/2；这个数表达图库采用状态，不表示前述失败批次已完成。
7. 通过网页“添加季 → 新建空白季”创建第 2 季 `2-a453db54-fce171da6825`，未导入剧本和正式清单。打开系列图库能看见第一季两套造型，点击白色礼服“接入本季”，第二季仅显示所接入的礼服。详情包含第一季创作来源、首次正式编号、具体来源图片、独立根版本和“跨季复用”来源；衍生抽屉显示明确选定的本地版本。
8. 白色礼服本地接图 `img-67a107fde2b4683a662cc62e7782586af3c8300b3e49a823445a969d03f83d7c` 与第一季 `img-560e15e477ef7920f4816c764e0b3ab40f7a1bf1d03e2cac0e9bcac1c505eb99` ID 不同，SHA 同为 `90f2aa97eb64678237f609becad46e7df9e3cdfd625dc534c5e3e3c4d1c88222`，回执明确保存来源项目、造型与图片。实测暴露前端缺少 `cross_season` 来源枚举，已修复；17 项适配器测试通过，网页重开后无该错误。
9. 接图目录核对后，新接图意图也统一保存实体／造型路径。已经冻结的旧意图仍沿用旧目录，避免改变不可变回执；9 项系列图库回归通过（`t13-intake-path.log`），包含旧意图恢复。重启开发服务后通过网页接入常服，新本地图片 `img-3039566797d81980fdc77a433d997b01fe4bd0adb4734904a4fa04e98f958b68` 位于 `输出/资产图/角色/林舟--5e4ecc35754737ce/常服--cf51611293480d37/`，SHA 与样例 A 相同。第二季页面分别显示礼服和常服，两个“接入本季”按钮均变为“已接入本季”。

完整的“网页内部分析／导表 → 生成 → 多次返修 → 历史选图 → 再衍生 → 后续季匹配”尚未执行通过。当前页面缺少真实分类与生成执行依赖；本轮不为验收改造新的浏览器出图后端，也不以服务回归替代该界面完成条件。

## 真实图片编辑质量样例

提供者：本会话内置 OpenAI ImageGen 工具；工具未返回可核验的模型版本名称，因此不猜测版本。执行方式为内置工具，未使用 CLI/API key。该工具与工作台分类运行时分开记录。

样例 A：`quality/sample-a-black-coat.png`，SHA-256 `0dd5bec35f609f40e592b1d992b63f7f2bad28b2be47f7e361e3f84667393429`。

样例 B：`quality/sample-b-white-suit.png`，SHA-256 `90f2aa97eb64678237f609becad46e7df9e3cdfd625dc534c5e3e3c4d1c88222`。B 以 A 为唯一编辑目标。

生成提示：虚构成年男性林舟，28 岁，黑色短发、深棕眼、窄椭圆脸、左眉细疤，正面自然站立，头部至膝部，双手自然下垂，浅灰背景和柔和光照，写实 3D 角色图；黑色立领外套、灰裤，无文字。

编辑提示：只把服装换成白色翻领西装、白色裤子和衬衣、银灰领带，完整替换黑色立领外套；保持同一人的五官、发型、左眉疤痕、肤色、身体比例、姿势、手的位置、构图、背景和光照，不重设计面孔。

目视结果：**通过该受控样例**。B 的脸型、眼鼻口、发型和眉部疤痕可辨识地延续 A，姿势和背景保持，白色西装与银灰领带明确出现，旧黑外套消失。此为一个样例的视觉判断，不证明所有人物或所有变化都能保持一致，也不证明工作台端到端执行已通过。原始完整提示在本会话工具调用中保留。

## T01–T36 证据索引

“服务覆盖”只描述有明确断言的自动化用例。最终本轮执行状态以全量结果为准。所有相关测试中的微型 PNG 都是执行协议夹具，不能算真实图像质量验证。

| 场景 | 服务覆盖与可定位证据 | 本轮实际界面／真实图像状态 |
| --- | --- | --- |
| T01 两种当前生产来源 | `tests/series-production-authority.test.mjs` 内部直接建队、真实外部表导入 | CLI 导入及建队通过；网页出图受环境阻塞 |
| T02 旧累计不得覆盖人工字段 | 同上 `series sync uses current internal production fields` | 定向通过 |
| T03 明确分列实体造型 | `tests/external-asset-explicit-identity.test.mjs`；任务 03 验证记录 | 样例表一个主体两造型通过 |
| T04 三项表确定性分组 | [任务 03 验证](t03-validation.md)、导入身份相关回归 | 本轮未重做三项表网页导入 |
| T05 自由造型不改清单 | `gallery-single-visual-derivation.test.mjs` ordinary/free 链路 | 服务覆盖；网页生成未执行 |
| T06 后季首次绑定自由造型 | `engine/asset_evidence_compiler/tests/test_series_free_binding.py`，`series-gallery-service.test.mjs` | 服务覆盖；真实剧本匹配未执行 |
| T07 第三季继续复用 | `series-production-service.test.mjs` S01/S02/S03，`test_series_free_binding.py` | 服务覆盖 |
| T08 并发首次绑定 | `test_concurrent_seasons_get_one_binding_and_never_modify_creation_project` | 服务覆盖 |
| T09 重分析保留自由造型 | `series-gallery-service.test.mjs` reanalysis retains a free visual | 服务覆盖 |
| T10 多人共享要求独立参考 | `gallery-derivation-batches.test.mjs` ten independent people | 服务覆盖；真人批量质量未执行 |
| T11 五类衍生 | `gallery-single-visual-derivation.test.mjs` 五类别参数化用例 | 服务覆盖；真实样例仅角色 |
| T12 目标变化优先 | 同上 A→B→B2→C 检查冻结提示；真实 A→B 样例 | 独立 ImageGen 样例通过；工作台请求链未完成 |
| T13 普通出图不启动衍生 | `series-production-service.test.mjs` new visual waits…，含普通和重建队列断言 | 定向通过 |
| T14 10项中2项缺图 | `gallery-derivation-batches.test.mjs` ten independent people | 服务覆盖 |
| T15 同批补图一次提交 | 同上 reference arrival、ten independent people | 服务覆盖 |
| T16 暂停取消重启 | 同上 pause survives、pause fences submission | 服务覆盖 |
| T17 重试固定参考快照 | 同上 submission crashes、production lane retries | 服务覆盖 |
| T18 并发首图只采用一张 | `gallery-single-visual-derivation.test.mjs` competing first results | 服务覆盖 |
| T19 再次生成保留候选 | 同上；`gallery-independent-products.test.mjs` history/candidates | 服务覆盖 |
| T20 原样复用等来源补图 | `series-gallery-service.test.mjs` missing sources wait；`series-production-service.test.mjs` | 服务覆盖 |
| T21 来源更新需接受 | 同上 source changes require explicit acceptance | 服务覆盖 |
| T22 删参考不级联删目标 | `gallery-single-visual-derivation.test.mjs` A→B→B2→C 删除断言 | 服务覆盖 |
| T23 本季与系列范围 | `series-gallery-service.test.mjs`，任务 09 验证 | 第一季两套造型，第二季按需接入一套；网页及独立回执核对通过 |
| T24 同名目录隔离 | `gallery-entity-catalog.test.mjs` new production queue separates subjects and styles | 样例实体／造型目录通过 |
| T25 暂停旧批不准转换 | `season-migration-preflight.test.mjs` idle or paused unfinished queue | 定向通过 |
| T26 三类编号幂等转换 | 同上 season IDs retain native/external prefix | `S00 → S01` 网页通过 |
| T27 碰撞及中断恢复 | `season-migration-execution.test.mjs` phases；preflight collisions | 定向通过 |
| T28 手改迁移再建队 | `series-production-authority.test.mjs`、migration execution、实际样例 | 网页转换＋CLI 新队列通过 |
| T29 不可变历史保留 | `season-migration-execution.test.mjs`，`series-production-service.test.mjs` migration preserves immutable gallery identity | 原表校验通过；服务历史对比覆盖 |
| T30 原表缺失仍保留内容 | migration delivery Python 测试；实际正式资料独立建队 | 服务覆盖；本轮未删除原表做网页复验 |
| T31 临时／候选／已采用区分 | `series-production-service.test.mjs` old temporary、migration preserves… | 连读、重启、完成度不误报定向通过 |
| T32 既有操作回归 | `gallery-service`、`gallery-revision-e2e`、`gallery-external-revision-chain`、`gallery-derived-groups` | 外部真图绑定与浏览通过；这些文件在最终全量中通过 |
| T33 普通内部／外部分组收纳 | `gallery-entity-catalog.test.mjs` 两来源、`gallery-ui-contract.test.mjs`；[任务 05](t05-validation.md) | 本轮转换后样例收纳通过；普通双来源网页生成未重做 |
| T34 A→B→B2→C | `gallery-single-visual-derivation.test.mjs` ordinary/external × formal/free | 服务覆盖；真实工作台连续链未执行 |
| T35 组内独立后转换 | `gallery-entity-catalog.test.mjs` internal/external independent styles；migration稳定身份 | 分段服务覆盖；整条真实界面链未执行 |
| T36 衍生、多次返修、历史再衍生 | `gallery-independent-products.test.mjs` each product keeps candidates…、public adapter and API… | 服务覆盖；真实工作台连续链未执行 |

## 审查

Standards 与 Spec 两轴均找到旧接图恢复路径重算的问题，已修复并用旧版本→新版本真实切换复现脚本闭环；永久回归包含平铺旧路径和新分组路径。消费者追加审查发现外部绑定的类别必须与编号一起读取，已修复并补测试。审查没有将未完成的网页验收计为通过。

## 全量问题闭环记录

首轮 `npm run check` 已运行所有 Node 文件，记录 2686 个测试、2679 通过、2 失败、1 取消、4 平台跳过；该轮命令**未通过**。三处结果分别为：并发候选快照遭遇硬链接退役后的元数据变化；预设 Vite 测试挂起后终止该子进程；旧系列并发测试等待已经删除的临时主图返修回调而超时。

候选快照问题独立重复至第 14 轮复现，修复后 60 轮并发全部通过，并补充硬链接退役与持续变化拒绝两个测试。仅创建阶段最多重读三次，严格读取和完整快照身份比较保留。预设测试隔离缓存并关闭不需要的监听，添加 60 秒上限；原业务断言不变。系列并发测试改为真实执行租约内的引用同步，不再等待旧写入。三文件联合复测 `t13-final-failure-regression.log` 为 18 通过、1 平台跳过。

另外：图库消费者回归 123/123（`t13-consumers.log`），Python 两组 131+190=321 项通过（`t13-python.log`），桌面 Release 构建 0 警告、0 错误（`t13-desktop.log`），最终类型检查和 UI 构建通过（`t13-final-typecheck.log`、`t13-final-build.log`，现有 chunk 大小提示未作为失败）。完整复核命令日志为 `t13-verified-check.log`，最终 2688 项、2682 通过、2 失败、0 取消、4 平台跳过，耗时约 19 分钟。两项失败都是下述已修复的清理钩子，其他全量用例没有失败。该命令因 Node 失败停止，Python 与桌面结果来自本轮单独执行，未冒充命令后续步骤已运行。

第二轮两项 supervisor 测试清理钩子失败，独立循环第 2 轮复现 `ENOTEMPTY`：后台重建准备任务仍在写 `.ka/state` 时，测试已经开始删除临时目录。`748a510` 在这两项测试的清理钩子先等待全部相关 supervisor 的 `shutdown()`，再删除各自的临时根目录；业务断言不变。修复后两项连续 12 轮全部通过（`t13-supervisor-cleanup-stress.log`），完整相关文件 85/85（`t13-supervisor-cleanup.log`）。此修复没有重启当时仍在运行的其余全量用例；最终报告保留原全量失败记录，并单列修复后复测。
