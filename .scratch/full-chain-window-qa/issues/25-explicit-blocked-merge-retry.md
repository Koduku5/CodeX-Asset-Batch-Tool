# 归并耗尽后缺少显式、有历史记录的重试

Status: done
Blocked by: none

源码已实施，等待更新诊断包后的原任务实窗验收。第二季的原 block-001 仍 blocked/attempts=3；024只修复后续分类判断，不能越过现有失败上限。原“继续任务”只 start/schedule，永远不能恢复该块。测试项目的失败记录没有直接编辑清零。

拟定最小方案：用户从现有继续入口明确确认重试；新增专用 retry-merge API，输入 operationId、blockId、expectedAttemptHash。只允许明确终态的语义校验失败，源文、冻结计划、候选、前驱和旧执行绑定必须一致；活动调用、未明执行收据、完成/取消和坏数据均拒绝。仍使用原项目 merge owner 和 run control lock，不绕过现有调度器。

失败历史可用原 attempts 文件原子转存到同目录 retry-history/<requestId hash>.json；文件内容保存完整原失败状态。操作成功后原位置不再有失败预算，后续只由普通 scheduler 重试。转存和请求结果一体，重放同 operationId 校验旧 block/hash 后只返回已接受，不能把新一轮失败再次清除；不同请求面对空源或已变化 hash 必须拒绝。路径须检查项目范围和无链接，目标不可覆盖。实现时继续评估 rename 的持久性与重放合同，不能只用 Copy+Delete。

拟修改：merge-block-attempt-state 的历史归档方法；独立 merge-retry-request helper 做 source/plan/chain/fence 校验与 owner 协调；supervisor 新方法；first-merge-block-state 公开 attemptRevision/canRetry；现有 screenplay-project-api-routes 与 adapter command；use-screenplay-pipeline-actions 的继续入口显示具体确认并调用；presentation 提示可操作恢复。不改三次自动重试上限、不伪造原尝试成功、不删除已有候选、跨季库或图片。

测试：5项服务/API测试通过。覆盖旧、新两种归并协议三次校验失败→显式重试→仅归并恢复，已完成提取复用；历史完整；响应丢失/重复请求不重新清除新失败；陈旧 hash、活动调用、未结执行收据、已取消、输入变化、暂停/继续换 fence、坏历史/目录联接拒绝。类型检查及31项模块/布局合同通过。没有放宽550行 supervisor限制；独立 helper 通过现有工厂委托。025已保存8份修改前文件、新增2文件的正反补丁及哈希，rollback.ps1 干运行验证10文件通过。正在运行025全量检查，尚未有最终结果。下一步装入诊断包，在窗口中恢复原第二季。

实窗闭环：诊断06原第二季，取消重试确认保留blocked/3次；确认重试后原369字节失败文件完整转存retry-history/86d249cb1308907cd8028cd47547e339275b87970104af839673b29e89ee24dd.json；原6路提取复用，实际归并完成并进入7资产的人工核对。22-season-two-retry-committed.png、025-runtime-retry-dialogs.json。027另修监听effect没有观察块状态的问题，不影响此次实际提交。完整025检查Node2827项，2822通过/1夹具失败/4条件跳过；028已补齐夹具并通过12项定向回归，不能把该全量命令改记为exit0。
