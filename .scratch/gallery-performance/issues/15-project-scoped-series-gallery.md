# 15: 收窄系列图库读取作用域并取消空闲全量轮询

**What to build:** 让读取季级项目 A 的系列图库只同步 A，并在没有系列界面消费者时停止完整目录轮询；跨项目补偿作为独立维护工作观察和运行。

**Blocked by:** 03：补齐浏览器图库媒体鉴权；06：统一项目图库目录、搜索和工作台完成度；09：让出图、返修、衍生和系列接入立即更新投影；14：统一图库异步生命周期与选择语义

**Status:** done

**Source:** [图库性能、正确性与安全改造规格](../spec.md)

- [x] GET 项目 A 的系列图库不写入、导入或删除项目 B、C 的图库数据。
- [x] A 同步失败返回明确失败或 stale 状态，不吞掉失败后返回陈旧成功。
- [x] 全工作区补偿迁到独立启动维护或显式维护任务，不由具体图库 GET 触发。
- [x] 系列界面没有消费者时不再每 15 秒读取完整目录；轻量 head 变化后才加载数据。
- [x] 同进程系列写入通过局部失效立即更新，本季已接入图和来源更新接受语义保持不变。
- [x] 至少两个无关季级项目的作用域、失败和浏览器媒体测试通过。

## 完成证据

- 系列图库 GET 从 `syncAll()` 改为串行执行目标项目的 production sync 与 gallery sync；A 的任一步失败会直接中止并上抛，未读取陈旧 catalog，也不会触发 B、C 的同步、导入或删除。
- `syncAll` 保留为显式服务维护入口，并以 `maintainAll` 明确暴露；具体图库 GET 不再调用全工作区补偿。
- 新增只读 `/series-assets/gallery/head`：以系列库、目标项目图库/生产状态以及同系列成员接入状态的有界文件身份生成 generation，不构建完整造型目录，也不执行同步写入。
- 系列弹窗显式登记消费者；无消费者时既不预读完整目录也不启动定时器。有消费者时每 15 秒只读 head，仅在 generation 变化或上次读取失败时重载 `/gallery`；关闭/切换项目后的迟到结果不能提交。
- 接入与接受更新仍直接采用 PUT 返回的新 catalog，并触发既有本季刷新回调；共享图片 URL 继续通过浏览器 capability helper，GET/HEAD 与跨项目拒绝语义保持不变。
- `node --test tests/series-gallery-service.test.mjs tests/series-assets-media-route.test.mjs tests/browser-session-security.test.mjs tests/browser-api-fetch.test.mjs`：20/20 通过，覆盖 A/B/C 作用域、目标失败不返回旧成功、相关季 head 变化、空闲轮询形态及浏览器媒体 capability。
- `npm run typecheck`、`npm run check:gallery-modules`（`NODE_MODULE_SYNTAX_OK=711`，服务端入口可导入）与 `npm run build` 均通过；构建仅保留既有的大 chunk 提示。
- 扩展系列生产回归 34 项中 33 项通过；`old temporary images remain readable references and cannot become an adopted target` 在本工单修改前所属的图库临时引用路径仍有既有失败，本补丁未修改该路径，留给最终发布验收显式处置。
- 跨服务、路由、契约、hook 与测试的必要范围为 8 个文件、232 行（+197/-35），使用自定义门禁上限 9 个文件/350 行且 0 条范围警告；未调用模型、未发起付费生成、未访问或修改生产项目 `project-8cfc144c8daa`。
