# 归并中途暂停后继续空转

Status: ready-for-agent
Blocked by: none

实窗诊断包 03：文娱5集测试 continue/start/schedule 均 202，但 schedulerActive=false、activeCalls=[]，归并块永久 retrying，lastErrorCode=SCREENPLAY_RUN_PAUSED，attempts=1。旧模型调用已排空，无执行收据。上游 parallel matching 在开始下一任务前执行 pause 授权；merge runner 将该控制事件错误计为失败并清除执行收据；下游 readiness 排除 retrying，继续又改变 fence，旧 retry fingerprint 无法绑定新 epoch。

GATE: Local Fix / Staged Refactor（一条恢复链的局部修复，不改架构）。只允许 scheduler-merge-readiness、merge-block-runner 与 supervisor 回归，预算 200 行。契约：真实输入/predecessor 仍就绪时接纳未耗尽重试；旧 retry 必须能从已校验 run 操作账本的历史 fence 重算完整 fingerprint，不能仅凭 projectId 或错误码放行；失败预算保持三次，未知调用与输入变化仍拒绝；暂停本身不消耗失败预算；成功提取和并行匹配 checkpoint 保留。修改前文件在 rollback/010-merge-retry-resume。红测必须复现空转及暂停计数，绿测覆盖旧格式恢复、错 fingerprint/耗尽负例与新旧协议暂停继续，然后实窗复测。失败则停止扩大修改并按 checkpoint 回滚。
