# 普通项目分组与各造型独立操作核对

> 编号提示：本记录保留核对时的旧任务编号。2026-09-07 拆票已发布，原 06 的通用能力移入新 06，新造型部分顺延为 07，原 07–12 顺延为 08–13；当前映射见 [任务调整记录](ticket-adjustment-proposal.md)。后文“尚未发布”等文字为当时状态。

日期：2026-09-07。依据用户本次要求核对计划与当前未提交工作区；本记录不将任务 05、06 标记为完成。

## 结论

普通项目应拥有实体分组、各造型独立主图与历史、返修及连续衍生能力。基础形态仅承担默认参考和实体封面角色。跨季开关只限制系列范围浏览、跨季匹配与接入，不决定本地造型的操作权限。

## 代码证据与未完成边界

| 核对项 | 当前证据 | 结论与负责任务 |
| --- | --- | --- |
| 普通图库入口 | `src/ui/features/gallery/gallery-launcher.tsx` 的图库按钮只检查项目；`gallery-dialog.tsx:256` 的系列条件包围 SeriesReuseDialog，另一处只显示项目名称 | 图库本身未被系列开关锁住 |
| 普通项目造型登记 | `src/server/gallery/style-operations.mjs` 的 listStyles/registerStyle 不检查系列状态；`style-contracts.mjs` 允许空季号与空正式绑定 | 稳定造型身份基础已经存在，不代表全部造型操作完成 |
| 普通内部已归并身份直接接入 | `src/server/asset-identity-storage.mjs:39` 的 getIdentity 只读取 imported ledger；`style-operations.mjs:30` 同样只合入外部身份，旧图回退独立 legacy entity | 内部共同归属尚未接入该视图，任务 05 必须直接消费已确认内部身份，禁止要求导表绕行 |
| 实体展开多个造型界面 | `src/ui/features/gallery/gallery-dialog.tsx:329` 仍给 GalleryGrid 传 visibleAssets | 完整实体／造型层级和各造型入口待任务 05 |
| 图片及返修历史 | `style-read-adapter.mjs:49` 通过 legacyAssetKey 关联已有图片；`gallery-revision-service.mjs:291` 仍按源资产身份和 parentImageId 创建返修 | 旧正式资产图片家族有可读版本历史，不能推导任意自由造型的新图已被完整支持 |
| 新造型与连续衍生 | `gallery-derivation-operations.mjs:135` 复用源 assetKey，并把源图写入 parentImageId；`style-operations.mjs:79` 参考验证仍通过旧图片家族取图 | 现有衍生是旧资产／用途图片组流程；新目标图登记、按造型返修、B 再衍生 C 待任务 06 贯通 |

## 已修正规划

- 规格明确普通项目共有能力、已归并内部资料直接接入、任意造型独立操作，以及明确来源优先于默认参考。
- 任务 03：沿用上游语义默认判断，人工修正为可选操作；普通内部默认判断与制表携带仍在本票验证范围。
- 任务 05：补齐普通内部与外部两条来源、实体层级、各造型独立返修入口与主图／历史隔离。
- 任务 06：明确非默认、自由和衍生造型都可作为来源，必须走通 A 校服 → B 礼服 → 返修 B2 → C 战损礼服。C 引用 B2，但不成为 B 的图片版本。
- 新增 T33–T35，并纳入任务 12 联合验收；开启系列前必须先验证普通项目流程。

## 本次验证

执行 `node --test --test-concurrency=2 tests/gallery-style-catalog.test.mjs tests/external-asset-explicit-identity.test.mjs`。

18 项通过，0 失败，0 跳过。日志：`gallery-capability-audit-tests.log`。覆盖造型登记／恢复、旧图库兼容、参考关系分离、真实 Excel 导入导出、稳定身份与事务恢复。这是现有基础回归，不是 T33–T35 的端到端验收。

任务 03 尚待最终完整回归及最新改动审查；任务 05、06 尚未实施。所有既有工作区改动保留，本次未暂存或提交。

## 后续代码细查与需求对齐

2026-09-07 只读细查补充，未执行额外测试：

- `gallery-lightbox.tsx:457` 已有“返修这张”，会传递选中历史版本的 imageId；后端也支持衍生组历史版本返修。应复用这项能力，不能声称历史图片不能返修。
- `gallery-derivation-drawer.tsx:61` 的衍生界面只提交资产当前主图；后端 createDerivation 本身接受具体 imageIds，不限当前主图。主要需补详情／历史的衍生入口和正确结果归属。
- `service-contracts.mjs:17` 仅按 assetKey＋purpose 计算衍生组 ID，因此同资产同用途不能分开多份产物；`receipt-registration.mjs:68` 对非主图结果自动推进用途组当前图。
- `gallery-lightbox.tsx:460` 的采用按钮及 `service-current-operations.mjs:60` 的切换入口只支持主图。衍生图片“采用满意历史版本”仍有缺口。
- `trash-delete-selection.mjs:17` 对 parentImageId 做全索引递归闭包，不区分用途组。因此仅分离跨造型参考还不够，三视图→海报这种同造型跨产物参考也需分开；保留旧回执原文，通过版本化合同和兼容读取处理。
- 用户已确认同用途不同产物分别有历史，以及快捷预设＋自由要求；收纳开关默认关闭。用户担心深层嵌套，造型内平铺产物并按需查看来源的展示方案仍在对齐，独立衍生／返修历史的新票尚未正式发布。
