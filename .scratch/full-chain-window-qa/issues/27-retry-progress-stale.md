# 归并状态改变但块数不变时，监听保留旧错误

Status: done
Blocked by: none

诊断06实窗已接受025重试并开始实际模型调用，GET状态已是recovering/activeCalls=1，但CURRENT BATCH仍显示原blocked/三次失败。切换项目再切回才刷新。请求轨迹027-retry-poll-trace.json显示轮询正常；不是后台未运行。

根因：use-screenplay-pipeline-presentation的effect读取mergeBlocks内的status、错误和canRetry，却仅依赖mergeBlocks.length。blocked→recovering时总数、已提交数及running布尔值均不变，effect不再发布新进度。

GATE: Local Fix。把当前blocked块提升为稳定的派生引用，并加入effect依赖；不以每次新建的整个records数组作为依赖，避免循环更新。只改1个源文件，修改前快照rollback/027-retry-progress-stale。用独立真实React浏览器组件先复现同数量blocked→recovering残留，再验证错误内容更新与恢复提示；类型及架构检查。最后更新诊断UI实窗确认。

源码已修，独立Edge+真实React页面先红后绿：恢复后由原错误变为“已完成0/1个归并块”，再次失败显示新的错误。证据027-presentation-red/green.json；green记录中的favicon404及createRoot重复警告来自测试页热更新前的累计日志，不是产品窗口错误。类型检查及31项模块/布局检查通过，源码回滚干运行通过。未装入诊断06，仍需后续编译UI后的实际窗口复核。
