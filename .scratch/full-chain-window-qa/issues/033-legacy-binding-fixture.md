# 033：旧版解绑中断夹具需要直接保存历史状态

完整检查 030 实际执行 2836 项：2830 通过、2 失败、4 条件跳过。两个失败均在 gallery-external-revision-chain 的 legacy recovery、formal main=false，预期新版本 unbind 继续抛 GALLERY_OUTPUT_PATH_CONFLICT。但 026 已修复该路径，新 API 不再生成旧版半写状态，因此夹具不能继续依赖已修复的缺陷。

GATE：只修改该测试的历史夹具构造，保留旧读取适配器、旧索引版本和不可变回执，直接写入历史版本仅修改 binding-state 的状态，断言 current 原样保留；后续仍通过生产服务验证恢复、改绑、解绑、采用、删除/还原、血缘和回执字节不变。不能通过删掉 legacy 用例或放宽真实恢复断言让测试通过。修改前已保存 033-legacy-binding-fixture 快照。
