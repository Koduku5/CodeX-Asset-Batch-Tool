# 退役旧剧本提取引擎

Status: ready-for-agent
Blocked by: none

用户明确授权：旧调用入口、旧执行链、旧 Skill/ref 和打包依赖一并清理，当前模型业务规则使用可编辑 Markdown。

## Gate

- Structural decision: Refactor Backlog。Execution decision: Staged Refactor。此处是经用户明确授权的旧能力退役，不是宣称外部行为完全不变的纯重构。
- 证据：旧 action 主入口已禁用，worker/Python引擎/打包清单仍保留；重要性重评可按 engineRunId 回到旧硬编码提示；旧跨季审核及恢复调用 series_review.py。
- 保留：当前逐集六任务、实体视觉归并、Markdown重要性、人工审核/锁定/发布、外部表、图片执行、Excel/季号转换、既有结果和图片的读取。原包、诊断包及实际运行数据不改动，不操作原任务。
- 退役：旧Python提取引擎、旧SDK分析/世界观/视觉规格worker、三个旧上游Skill、旧重评和跨季审核执行入口及其专用依赖。旧执行记录不触发旧引擎；无法由当前协议继续的未完成旧任务明确告知重新分析。当前普通/外部导入跨季功能保留。
- 阶段一：删除可达旧执行分支，分离共享子进程运行器；验证现代重评及跨季。预计新增/修改实现不超过200行，删除旧分支另计。
- 阶段二：删除旧专用模块、脚本、Skill和它们的专用测试；清理action注册和完整性元数据。以依赖闭包审计清单为删除预算，禁止按名字把整个engine或codex-agent目录都删除。
- 阶段三：清理发行复制/必需文件/依赖/构建检查和相关测试。保留当前Node/Python图片和表格能力，新增/修改实现不超过200行，删除清单另计。
- 阶段四：清理可确认废弃的旧归并执行资源，保留历史完成结果读取；相关说明更新。若与当前运行协议耦合，先确认停止/恢复边界，不伪造旧任务已迁移。
- 验证：删除前现代功能基线；删除后模块导入、悬空路径扫描、旧入口不能dispatch、现代Markdown请求、历史记录保留、跨季/导表/出图任务生命周期回归、打包/类型/构建。
- 回滚：049-retire-legacy-screenplay-engine保存实施前工作区文本快照、实际本轮差异和逐文件哈希；不得回滚前序改动。
- Authorization status: approved refactor stages（用户“那一并清理啊”）。

- 用户补充授权：全部出图已走 App Server，删除第四个 ka-imagegen-orchestrator Skill、registry、完整性校验、复制目录、旧桌面轮询/票据/自动提交及其专用测试；保留 managed-codex-workspace、App Server 三类 lane、历史状态读取与安全取消。
