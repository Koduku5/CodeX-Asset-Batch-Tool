# 11: 生成并安全提供 1600 像素无损预览

**What to build:** 为当前图片提供内容寻址的 1600 像素 lossless WebP 预览，在不修改原图的前提下保留透明、方向和色彩，并通过现有浏览器安全边界提供服务。

**Blocked by:** 03：补齐浏览器图库媒体鉴权；05：交付首条持久 JSON 浏览链路

**Status:** done

**Source:** [图库性能、正确性与安全改造规格](../spec.md)

- [x] 预览最长边不超过 1600 像素，使用 lossless WebP，保留透明通道、应用 EXIF 方向并复制 ICC profile。
- [x] 缓存身份包含源内容和处理规格版本；同键请求 single-flight，普通并发最多 2、超大图最多 1。
- [x] 预览使用同目录临时文件和原子发布，失败不覆盖旧派生文件、不修改原图。
- [x] 预览媒体具有稳定 ETag 和精确 GET/HEAD capability；未授权和跨项目访问继续拒绝。
- [x] 缓存不设总量上限、不做 LRU、不自动淘汰；磁盘不足返回真实错误，绝不删除业务文件。
- [x] 透明、文字、细线、旋转、ICC、超宽和超高样本通过视觉与字节合同测试。

## Comments

- 新增项目内内容寻址缓存 `.ka/state/gallery/previews/lossless-webp-v1/`；处理规格版本与源 SHA-256 同时进入缓存身份。生成器使用现有 Pillow/WebP，执行 EXIF transpose、1600 像素 LANCZOS 缩放、lossless/exact 编码并复制 ICC profile。
- 新增严格 RIFF/WebP 字节检查，只接受单帧 VP8L 无损内容，拒绝 lossy/animated/越界尺寸输出。相同项目根、规格和源内容由进程内 single-flight 合并，并保留跨进程安全目录锁。
- 普通生成共享两路许可；40 MiPixels 及以上任务另经单路超大图许可，且等待超大许可时不占普通槽位。缓存没有目录扫描、容量预算、LRU 或清理器。
- 预览与元数据先写入目标同目录临时文件并 fsync；损坏缓存替换前移入同目录备份，双文件发布失败会恢复旧派生。生成错误、注入的发布中断和 `ENOSPC` 均验证不会删除旧缓存或任何业务文件；原图只通过不可变 blob 读取。
- 新增 `/api/projects/:projectId/gallery/:imageId/preview` 精确 GET/HEAD 路由，响应 `image/webp`、稳定内容 ETag、immutable/private 缓存头；浏览器 capability 白名单只增加该精确媒体路径，错误 token、缺 token、错误 Origin 和写方法仍拒绝。服务读取仍先在请求项目的索引中解析图片并在生成后复验项目根身份。
- 验证证据：新增 Pillow 视觉/字节合同 4/4；API、浏览器安全、adapter、结构聚焦回归 47/47；图库服务完整回归 100/100；`npm run typecheck`、`npm run check:gallery-modules`（`NODE_MODULE_SYNTAX_OK=709`）和 `npm run build` 均通过。构建仅保留既有 chunk-size 提示。
