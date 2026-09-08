# Audit Sweep Summary

- Reports: 2
- Modes: diff-regression-scan
- Targets: 2

## Top Findings
- [P1] src/server/screenplay-pipeline/episode-candidate-extraction.mjs:52 不可变答卷发布后、聚合状态提交前中断导致恢复失败
  Behavior: 六路已成功时重启恢复
  Evidence: 故障注入证明类别记录均成功，答卷含6 checkpoint，journal聚合仍为空；恢复报EPISODE_EXTRACTION_STATE_INVALID。改动前也存在。
  Risk: 已经完成的提取无法继续
  Recommendation: 按持久类别记录核对并重建聚合，已由83e40c1修复。
  Verification: 真实写入窗口故障注入后恢复成功，模型不重跑；公共v8 pause/continue和cancel排空独立验证通过。
- [P1] src/server/screenplay-pipeline/key-evidence.mjs:61 完整出场事实与全季剧情固定灌入模型造成溢出
  Behavior: 长剧消解和重要性
  Evidence: 30集×5次出场令匹配输入161073字节；同人物150事件接入后匹配210428字节。
  Risk: 不调用模型就全部pending或failed
  Recommendation: 完整事实保持持久化，模型默认keyEvidence；相关剧情仅按身份/视觉原文关联、用texts/evidence去重；f8e512f、55ea125已修复。
  Verification: 150事实与150事件压力用例通过，工作台完整150次，缺失默认上下文可按场取回。
- [P1] src/server/screenplay-pipeline/narrative-assessment.mjs:102 分页未计算解引用原文导致跨页比较失败
  Behavior: 早期铺垫与后期后果比较
  Evidence: 150事件元数据分页为三页，9组合中6个跨页组合超过128KB；看到全部事件仍然needs_review。
  Risk: 跨页因果材料实际未被比较
  Recommendation: 按固定材料和展开后的原文计算双方页预算，不提高输入上限；55ea125已修复。
  Verification: 无失败、最终assessed，早期和后期事件能共处有效输入。
- [P1] src/server/screenplay-pipeline/parallel-asset-matching.mjs:55 普通剧情共现形成过大的传递比较组
  Behavior: 多人剧情自动消解
  Evidence: 40角色、39普通交谈导致单组81316字节；0次模型调用，40项全pending。
  Risk: 普通共现令自动消解失效
  Recommendation: 移除共现union，仅按身份/视觉证据来源附加剧情上下文；c323f08、55ea125已修复。
  Verification: 40人反例及跨集身份揭晓通过。
- [P2] src/server/production-workbench-evidence.mjs:30 视觉关键证据没有显示到工作台
  Behavior: 核实造型原文
  Evidence: 实体证据、视觉关键证据、实际出场是不同片段时，视觉关键片段未出现在任何展示集合。
  Risk: 已保存设定用户仍无法核实
  Recommendation: 关键证据加入scriptEvidence并严格校验来源、去重，实际出场集合不变；25696f9已修复。
  Verification: 独立视觉引文显示、篡改引文拒绝、出场数量保持不变。

## Refactor Gate Candidates
- No refactor signals reported.

## Slimming Themes
- No slimming themes reported.

## Verification Gates
- No verification gates reported.

## Optimization Handoffs
- No optimization handoffs reported.
