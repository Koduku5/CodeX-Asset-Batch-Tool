# 032：Windows 子进程环境缺少 PATHEXT 时 DOCX 读取失败

状态：修复完成，真实 DOCX 和窗口继续验证通过。

证据：五集任务继续接口返回 SCREENPLAY_SOURCE_CHANGED，但桌面原件、导入件、停机备份的 DOCX SHA256 均为 025FE27A9FB6BFB7237F7D657EE40DD22A9949C4A70539A530135ACFD6AF42C4。直接调用打包版提取器复现 python.ps1 第 7 行 CantActivateDocumentInPipeline；诊断启动环境 PATHEXT 缺少 .COM 和 .EXE。正常环境提取同一文件得到 7536 字。

上游：诊断窗口由工具宿主启动，继承了不完整的 PATHEXT。下游：PowerShell 将 chcp.com 当文档处理而终止；DOCX 提取错误被冻结来源检查统一映射成换稿，继续任务没有进入调度。原始文件没有变化。

修复边界：仅在 Python 启动器的当前子进程环境补足 .COM、.EXE，保留其他扩展名、运行时选择、UTF-8、标准输入输出与退出码行为。随后同步诊断版 07 的脚本及清单。无需暂停、退出或重启窗口；不更改源文件指纹或任务检查点。错误分类的上层改进另外记录，不能通过跳过来源验证来恢复。

回滚：修改前已保存源脚本、运行中诊断版脚本和 release-manifest.json 至 artifacts/full-chain-window-qa/rollback/032-docx-native-environment。补充源码及运行时逐文件哈希检查回滚脚本。

红测试：tests/python-command-native-environment.test.mjs 在空 PATHEXT、只含 BAT/CMD/自定义扩展名的环境均复现相同异常；正常的小写 com/exe 环境通过。证据 032-native-environment-red.log。绿色要求三种环境均保留 Unicode 输入、执行真实原生进程、保留自定义扩展名及退出码 37；再用原宿主环境执行真实 DOCX 提取，最后点击真实窗口继续并确认任务恢复调度。

结果：4 项全通过，原宿主环境真实 DOCX 提取得到 7536 字且退出码 0。诊断07仅更新脚本及其发行清单哈希，没有重启进程。2026-09-09 06:46（本地）实际窗口点击继续后 lifecycle=running、activeCalls=1、schedulerActive=true，证据 032-five-resumed.json / .png。源码与运行时回滚脚本均干运行校验通过。
