# 剧本规则清理与 Markdown 编辑

Status: done
Blocked by: none

用户已明确授权：清理审计发现的规则散落与无效引用，业务判断不要硬编码，修改 Markdown 可以改变后续提取效果。

## Gate

- Structural decision: Refactor Backlog；Execution decision: Staged Refactor。
- 证据：规则读取全链路审计及 124 个历史请求；当前共享副本升级被无关出图定制阻断。
- 行为合同：现代逐集六任务、实体视觉归并、重要性评估的自然语言业务规则全部从 Markdown 读取；一个类别的完整提示在其 md 中，不在代码里补业务规则。新调用即时读取，已完成／未明调用不被偷偷清空或重新发起。
- 阶段一：迁移当前上游硬编码 prose（资源＋装填器，预算约 180 行净调整）；保留 schema、证据与状态约束。
- 阶段二：运行共享 Markdown 按文件更新并保留用户编辑，补齐来源记录（独立同步模块及测试，预算约 200 行）。
- 阶段三：清理旧分析五份非模型消费 ref 及 registry／校验／旧主 Skill 失效分支；保留仍有旧执行引用的 Observation 三 ref。删除预算为既有文档删减，代码修改约 100 行。
- 阶段四：现代上游 SDK 关闭宿主通用 Skill／项目文档；保存候选实际规则摘要，重要性总缓存绑定 Markdown 内容。预算约 120 行及测试。
- 基线：software-workspace、narrative-importance、actor-classification、episode-narrative-extraction、screenplay-codex-turn-ports 共 90 项通过。
- 验证：实际端口捕获 md 编辑前后请求、共享副本升级与定制保留、规则摘要记录与重要性缓存失效、Skill registry 完整性、相关回归与构建。
- 禁止：重置其他改动、删除现有项目／任务／参考图、覆盖原始发行包、重启当前窗口、变更出图业务及人工核对合同。
- 回滚：artifacts/full-chain-window-qa/rollback/048-editable-screenplay-rules 保存修改前文件；完成后记录逐文件 after hash 与差异。
- Authorization status: approved refactor stage（用户最新消息明确要求实施）。

## 验收

六类提取收到的业务 prompt 与对应 md 全文一致；归并和重要性没有备用硬编码提示；md 改动对下一次新调用可见；用户编辑不会在启动时被覆盖；已删除 ref 没有残留加载／注册依赖；原任务保持不动。

## 实施与验证

- 已迁移五类候选附加口径、角色／群演分类提示、归并的事件判断说明和重要性提示。剧情事件、世界观、制作说明原本已读 md，沿用同一读取入口。
- 已实现共享剧本 Markdown 按文件更新、用户定制保留；新增重要性文件随初始化补齐。候选成功回执记录实际规则摘要；重要性及归并缓存绑定规则内容。
- 已删除五份无模型消费者的旧 ref，收齐 JS、Python、registry、Skill 正文及元数据、打包与测试引用。仍有调用的 Observation 三份规则保留。现代上游关闭宿主 Skill／项目文档与通用工具发现。
- 基线及热编辑关联验证 95 项通过；补充归并编辑／缓存验证后 actor-classification 12 项通过。完整上游组合回归 191 项通过；引用清理／注册／打包等组合 55 项通过；旧引擎 Python 19 项通过。组合之间有重叠，不将它们相加宣称唯一用例总数。
- 686 个 Node 模块语法、服务导入、打包 PowerShell 语法、TypeScript、Vite build、git diff --check 通过。Vite 保留已有大 chunk 提示。
- 默认全工作区预算扫描包含前序任务的改动，报 169 文件、4169 行及一个旧文档未知行数；该检查未被排除文件或伪报通过。本轮用 048 修改前快照独立核对改动范围，四个阶段限定在上述授权链路；删除预算包含旧 ref 正文，依赖与测试闭包按实际范围重新核定，未扩展业务目标。
- 048 checkpoint 保存逐文件 before／after SHA-256、正反向差异及只在哈希匹配时恢复的脚本，检查模式通过。审计清单中的 80 份原包／诊断包／运行资源文件哈希未变。
- 本轮没有真实模型调用、没有制作或部署新版安装包；回归使用受控模型端口。原发布包、旧诊断包和实际数据未随源码修改。后续运行新版代码后，md 编辑对新调用生效；不能宣称旧窗口已采用此实现。
