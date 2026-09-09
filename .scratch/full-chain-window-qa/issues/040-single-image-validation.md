# 040：单项检查接受损坏图片，清除原正常预览

实窗诊断09：单项解析→复制提示词→真正imagegen生成1536×1024卧室→原生文件框回传成功。再次选择QA-reference-invalid.png，界面报“已收到测试图”，img.complete=true但naturalWidth/Height均0，原有效图被替换。040-invalid-test-image-accepted.png。

上下游：ValidationImageDropzone原生选择和拖放均调用receiveTestImage；该函数仅检查MIME并立即创建URL、替换状态。下游img解码失败没有对应提示，URL生命周期也分散在effect和setState更新器。GATE Local Fix Only：增加浏览器解码及最长15秒等待；失败不提交新图、不清空旧图，临时URL释放；并以最新请求门防止条件变化、卸载或后到的旧解码覆盖最新图。保持PNG/JPEG/WebP/GIF/SVG等浏览器可显示格式及现有单项手工出图流程，不改生产图库或队列。范围原hook、一个小浏览器预览辅助模块及异步回归测试，约100行；修改前hook已备份040。

验证：异步成功/失败/无尺寸/不返回的解码资源回归；真实窗口有效图→坏图保留→再次有效图→改条件清空。任一旧结果覆盖新图或URL未释放即退回诊断。运行中的单项分析已完成，当前只有前端测试预览，不存在后台生成调用。
