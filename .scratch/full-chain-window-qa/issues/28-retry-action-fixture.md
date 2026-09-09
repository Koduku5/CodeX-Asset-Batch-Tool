# 显式重试入口的旧控制器测试夹具补齐

Status: done
Blocked by: none

025全量检查完成Node2827项，2822通过、1失败、4条件跳过，故未进入后续Python/.NET。唯一失败是screenplay-explicit-workbench-stop的控制器夹具未提供真实controller始终有的mergeBlocks，分析卡经新的startOrContinue分支读find时失败。不是修改阶段行为断言来放行。

GATE: 只补齐空mergeBlocks，并增补blocked分析卡的取消/确认重试行为测试，确认后仍必须停在工作台，不启动世界观、制作说明或发布。1个测试文件，修改前快照rollback/028-retry-action-fixture。保留全部既有停止边界断言。

完成：显式工作台停止及新重试服务合计12项通过，028-retry-action-green.log；028一文件回滚干运行通过。027/028之后不重复26分钟全量Node扫描，待026已复现的图库缺陷关闭后统一全量验收。
