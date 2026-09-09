# 绑定导入图片的图库分类与封面投影

Status: ready-for-agent
Blocked by: none

实窗：导入 A/B 两张自建 PNG 并绑定角色 CHAR-001，采用 B 后 A 卡片显示“尚无主图”，角色筛选看不到两张图片。版本接口有完整两版且回收站恢复成功，图片未丢。上游 immutable receipt 保留 external 存储身份，style-read-adapter 有效绑定已正确映射 assetId，但 DTO 仍返回 external 分类，且封面仅对 imageOwner 图片提供。下游图库筛选依赖 assetType，打开详情依赖 currentImageId/coverImageId。

GATE: Local Fix / Local Fix Only。只改只读 DTO 的有效分类与已绑定 legacy family 封面。保留所有 style 家族 ID、创建来源、firstFormalBinding、收据、当前采用关系及解绑能力。不合并或删除家族。预算 10 行产品代码及 15 行测试；修改前文件在 rollback/019-gallery-bound-projection。红测验证已存在正式主图时绑定外图仍可阅读、不替换当前采用图；绿测覆盖 HTTP 投影、重绑、解绑恢复原家族与原收据不变。原包保持不变，实窗验收需更新诊断副本。
