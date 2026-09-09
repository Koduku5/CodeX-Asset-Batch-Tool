# 生物误提取普通人物导致归并重试三次后无恢复入口

Status: done
Blocked by: none

实窗第二季 qa-9ec20f16b120 的 7 个候选中，characters 和 creatures 各提取了林舟、陈禾。生物提示词未限定“生物”的制作分类含义。三次实际模型回执（04:33:19、04:34:55、04:36:14）均把同一人物的 CHAR 与 CREATURE 候选并成 characters，同时明确标记 reviewReasons=[category]。所有候选恰好消费一次。validateMatch 却将类别不兼容混称 MERGE_CANDIDATE_DUPLICATED，阻止进入已有人工核对流程；三次自动重试无反馈、结果重复，最终 blocked，继续按钮只能重新遇到同一 blocked。

GATE: Local Fix / Local Fix Only。不放开跨类别自动归并。上游补全生物类别定义；归并模型已明确声明 category 待审核且结构、指纹、候选守恒、历史引用和主体约束均有效时，将受影响身份的候选逐项保留在原类别，转 pending/category，由现有人工核对决定。其他合法身份/复用保留；未知候选、重复、遗漏、错误历史引用、群体冒充个人等仍拒绝。缓存仍必须通过同一校验。已 blocked 的历史任务还须另补显式、有记录的恢复路径，不得直接改 attempts 或伪装原尝试成功。

验收：复现实际 CHAR+CREATURE、未受影响历史复用保留、7项候选和证据不丢失、非法结构及群体晋升仍阻止、重启缓存复验，之后在原第二季任务恢复实窗核对。原文件与正反补丁保存 rollback/024-category-review-fallback。

## Comments

代码实施及定向回归完成：角色与系列21项通过；随后增强历史复用和错误历史版本测试再次通过，10项架构保护通过。done仅表示本项代码完成；实窗验收待025提供旧blocked任务恢复并更新诊断包，不代表第二季或整体目标完成。
