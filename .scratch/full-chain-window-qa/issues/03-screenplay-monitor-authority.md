# 监听页未读取当前剧本调度器执行状态

Status: ready-for-agent
Blocked by: none

实窗失败信号：五集候选提取或逐块归并实际运行，上方“运行中”，下方“资产提取与消解（未运行）”、阶段“等待”、计时缺失。截图 05-running-stage-mismatch.png / 08-fixed-resume-running.png，窗口红测 running-stage-repro.txt。

上下游：新流程的 run-control 管理活动调用及逐调用进程租约；旧快照只检查 execution.json。监听页、侧栏和后台计时都消费旧快照，单独改上方文字不能解决。修复应把当前流程经校验的活动租约投影到现有快照合同，并复用既有阶段计时模型；不能把持久 running 字样直接当进程活着，也不能让取消后的旧回执显示运行中。

GATE：按同一状态合同分段修复，新增一个只读执行投影模块，接入现有 snapshot 和计时观察；最多 6 个源/测试文件、300 行，维持 550 行模块上限。新增真实 supervisor / lease / snapshot 回归，先红后绿。保留旧流程和出图租约优先级。修改前快照位于 rollback/002-screenplay-monitor，提交时生成独立正反补丁。

验收：活动调用、暂停排空、完全暂停、取消和缺失/过期租约的状态准确；不泄露 leaseToken/runFence；项目切换后仍可观察后台任务；窗口阶段及计时与真实运行一致。
