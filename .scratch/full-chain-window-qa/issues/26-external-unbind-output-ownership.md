# 外部图片链解绑后稳定输出路径冲突

Status: ready-for-agent
Blocked by: none

实窗证据：诊断05 QA小样导表，两条独立外部图片链A/B均绑定CHAR-001，B为当前采用图。选A历史版本→更多操作→解除绑定→确认，返回 GALLERY_OUTPUT_PATH_CONFLICT / 两个主图片组不能共享稳定输出路径。截图21-unbind-output-collision.png，确认文本026-unbind-confirm.json。磁盘binding-state已由2条变1条，说明不是完整回滚；窗口仍显示缓存旧列表。

上下游：external-asset-operations.unbindExternalAsset先写binding-state，随后rebuildAndCache→projectGalleryReceipts分成external:A与characters:CHAR-001；gallery-index仍给角色组保留saved.outputByGroup的A原始路径，解绑后的A新组也选相同source.path，stable-output-paths严格检查拒绝。A原路径曾用于发布B主图，不能简单让双方继续写或清掉所有权。不可变receipt/blob与系列家族身份均应保留。

先新增实际服务回归覆盖两条导入链、采用第二版、解绑第一版、重启、重新绑定、两组图片及采用关系、交付字节和不可变回执。再确定最小修复及回滚文件清单；禁止关闭路径冲突或文件所有权校验。必须修复原半完成状态的重新加载，不能只保护新操作。

GATE：026红测试复现完整服务调用的同一错误。已保存 gallery-service.mjs / external-asset-operations.mjs 原件到 026-binding-publication。增加两个内部模块负责绑定后的 current 规划和可恢复元数据提交：对冲突/新成立且没有可转移所有权的组，从不可变 blob 创建独占新目录的输出副本；已有文件一律不覆盖。新副本完整后才记提交意图，随后绑定/current 在同一持久意图下更新；重启先完成意图，再读索引，完成的原始意图移入 binding-history。既有半提交状态通过当前绑定与旧主图的真实归属重建，不能清空图片、原回执或旧采用记录。需验证故障点、重启、再绑定和后续采用/删除，以及正常图库回归。
