# 剧本资产 V3 Shadow 合同

V3 目前是独立验证器，不读取或写入正式资产累计记录、Excel、注册资产表、图片队列。每次运行在：

`<project>/.local/asset-v3-shadow/<runId>/`

## 回滚节点

每次成功改变 shadow 状态都会在同一 run 下自动生成不可变 checkpoint：初始化、每集写入、封账、输入包、每份决策、实体化、视觉规划与投影。`status` 会返回当前 checkpoint，`checkpoints` 可列出节点，`rollback <checkpointId>` 可恢复到指定节点。

回滚只处理该 run 的白名单状态文件；替换前会把当前状态完整保留到 `rollback-backups/<backupId>/`，因此误选节点仍可恢复。checkpoint、备份和 rollback 都不会写正式剧本 cache、注册资产表、Excel 或图片队列。

## 调用顺序

1. `init`：提交全量冻结集数。
2. 各集并发 `ingest`：每集只提交本集原文事实、局部主体和实际视觉出现。
3. `seal`：要求所有冻结集都已写入；只冻结输入，并输出候选家族与未锚定主体审计清单。
4. `prepare-recall-audit`：对没有确定性共同称呼的 singleton 家族建立候选路由审计包；每一对分片都至少同包一次，不能用 Top-K 丢掉老周／周炎一类异名链。
5. `write-recall-audit` + `apply-recall-audit`：Agent 只返回“应进入同一后续消歧家族”的候选组，本地脚本合并候选家族；这一步不产生 SAME。
6. `prepare-identity`：每个多成员家族生成一个完整分区输入包。超大包按成员上限切片，保留相邻重叠成员和完整成员清单，不能截断。
7. `write-identity`：Agent 必须将该家族每个主体恰好放入一个分区；`cannotLinks`、`relatedLinks` 与 `unresolvedSubjectIds` 只是附加关系，不能代替分区覆盖。
8. `entities`：本地将分区实体化；没有身份回执的单例直接实体化。
9. `prepare-visual`：每个需要判断的实体输出一条完整时间线，而不是成对视觉案件。
10. `write-visual`：Agent 必须将该实体每条 appearance 恰好放入一个视觉形态。
11. `project`：仅生成旧正式资产记录形状的 shadow 投影，并同时给出 `baseDesignInput` / `formDesignInput`。

## 单集回执字段

```json
{
  "schemaVersion": 3,
  "episode": 1,
  "facts": [],
  "subjects": [],
  "appearances": [],
  "exclusions": [],
  "coverage": {"processedBlockIds": [], "unresolvedBlockIds": []}
}
```

- `sourceSha256` 由本地写入器从冻结原文注入和校验，不属于 Agent 输出字段。
- `facts`：每条有 `factId`、`kind`、`subjectId`、`predicate`、`statement`、`evidenceBlockIds`。`kind` 只用于路由，命题内容由 `predicate + statement` 保存，避免将剧本事实压缩成固定维度。
- `subjects`：局部主体，有生产类别、逐称呼证据、身份事实引用和视觉出现证据；它不是跨集实体。
- `appearances`：实际视觉出现，有顺序、视觉事实、连续性和 `formHint`。`formHint` 仅为本地优先规则提供输入，不决定跨集身份。
- 只在对白、档案或转述中被确认的身份主体允许没有 `appearance`；它保留在身份账本中，但只有所在实体至少包含一次实际视觉出现时才进入视觉形态和制作资产投影。
- `coverage`：两组 blockId 必须不重叠、并集等于冻结原文全部 blockId。未能判定的原文必须显式进入 `unresolvedBlockIds`，不能静默消失。

## 不可违反的边界

- 倒排命中只是候选家族，不是 `must-link`。
- 没有共同锚点的主体留在 `recallAuditSubjectIds`，不能因没有候选而被删除。
- 身份不确定时仍需放进单例实体；视觉不确定时仍需放进暂定独立形态。这样保留资产，不以遗漏换取低人工数。
- `scriptSetting` 只是对旧 Excel/资产合同的编译输出；V3 的推理源是结构化事实。
- 角色设计只读取 `baseDesignInput` 和 `formDesignInput`；设计推断不得回写事实、身份或视觉形态判定。
