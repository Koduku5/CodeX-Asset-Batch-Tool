# 任务 07 验收记录

日期：2026-09-07。分支：`codex/t07-single-visual-derivation`。完整纳入任务 06 的 `db5dccb099e9d359e079eee23b261d492004237e` 后实现本票。生产提交为 `39b94c8`、`be4c4f7`、`115bdb6`；`247a9c6` 仅移除类型文件末尾空行。未推送。原项目和任务 06 工作区只读，4173/4174/4175 服务及数据未改动。

## 完成范围与合同

- 独立衍生入口支持已有同主体目标和自由新造型。人物、生物、群演、道具、场景均有类别要求；已有正式目标读取当前生产设定。
- 复用任务 06 的 v5 队列、v4 图片回执、执行通道、确切来源图片与 SHA 快照、返修、历史采用和归档合同。目标主图拥有稳定造型身份，不成为来源的返修版本；自由造型使用内部身份，不伪造正式编号。
- 提示词冻结身份延续、当前目标设定、本次变化及类别规格，并明确变化优先。自由创作不改正式清单、生产使用记录、导入身份或既有 Excel 字节。
- 首个有效结果仅在主图为空时自动采用；并发完成及后续结果保留一个主图，其余为候选。补充用途仍属于相应造型。
- 来源预览可跨造型打开确切图片；Escape 返回原详情及选定版本。来源删除后目标不级联删除，仍能查看、返修、采用及衍生。
- 本票未增加任务 08 的批量等待、迁移或海报专用能力。

## 回归结果

| 检查 | 结果 |
| --- | --- |
| 任务 06 独立产物与造型目录前置回归 | 22/22 通过 |
| 完整 `npm run test:node` | 2656 项：2652 通过，0 失败，0 取消，4 个既有平台跳过；退出码 0 |
| 完整 `npm run test:python` | 两个发现目录分别 130、185 项，共 315 通过；退出码 0 |
| 最终定向回归 | `gallery-single-visual-derivation`、`gallery-api-routes`、`gallery-ui-contract`、`modular-architecture` 共 43/43 通过 |
| `npm run typecheck` | 通过 |
| `npm run build` | 通过；保留既有 three-vendor 大于 500 KB 的打包提示 |
| `npm run check:node-syntax` | 621 模块通过 |
| 最终差异空白检查 | 通过 |

完整回归覆盖功能主体及六条内部/跨季/外部导入正式或自由链路；此后界面修复和历史 B1 / 删除 B 的断言补强由最终 43 项、类型、构建及浏览器验收覆盖。没有排除测试文件、改并发规避问题、增加跳过或放宽合同。沙箱内子进程 EPERM 经批准在沙箱外重跑；成功结果才计入验收。

Python 使用项目已有 `D:\skill\CodeX-Asset-Batch-Tool\.venv\Scripts\python.exe`，设置 `KA_PYTHON_RUNTIME` 与 `PYTHONDONTWRITEBYTECODE=1`。完整原始日志已复制并逐个校验 SHA-256，保存于 `C:\Users\liuzhuonan\.codex\visualizations\2026\09\07\01a07a32-1687-75d0-94cb-8993ae715dbe\t07-verification`，包括 `t07-node-full.log`、`t07-python-full.log`、`t07-build.log`、`t07-syntax.log`。

## 行为覆盖

`tests/gallery-single-visual-derivation.test.mjs` 的 12 项包含：

1. 普通内部、跨季内部、真实外部登记服务三种项目，分别正式/自由目标，共六条 A 校服 → B 礼服 → 返修并采用 B2 → C 战损礼服。检查 B2 的确切图片及 SHA，A/B 主图不变，C 独立历史与归档；继续补充三视图、C 返修采用、从历史 B1 再衍生，删除 A/B 后目标仍在。
2. 并发有效首图及重复索引协调，仅一个主图，后续结果候选。
3. 五类别自由造型首图、Prompt 重绘、返修采用，无正式编号。

## 实际浏览器验收

独立服务 `127.0.0.1:4207` 使用真实 GalleryDialog、GalleryAdapter、API 路由、图库服务、返修服务、监督器及 CLI 发布流程，在系统临时目录建立隔离数据。Edge/Playwright 实际点击完成四组链路：普通内部/外部表导入 × 正式目标/自由目标，均通过。

每组实际操作 A → B、返修 B2、采用 B2、B2 → C、打开 B2 来源预览、Escape 返回详情、C 返修与采用，并校验 A/B/C 当前图片各自独立。检查桌面 1280×900、移动 390×844、暗色、减少动画、收纳同主体三造型及无页面横向溢出；浏览器 pageerror 为 0。

随后在界面删除 B 全部图片，在新的无图片缓存浏览器会话中查看 C 的来源不可读取提示，继续返修 C 成功，C 主图与 A 主图保持原值。图片内容接口有既有一年 immutable 缓存，因此旧会话能继续预览缓存来源；新会话验证的是实际服务端删除状态。两个场景均不改变 C 来源快照。

实际 UI 发现并修复：公开造型目录不含 images 时目标选择为空；来源预览 Escape 误关闭底层详情；浅色页面抽屉文字对比度。截图经过人工视觉检查。

验收的图片提供者使用小型 PNG 模拟产出，外部表解析使用既有测试边界；验证的是操作、任务、落盘、来源与采用合同，不代表真实模型画面质量或真实用户工作簿导入质量。

复跑顺序（需有已安装依赖及项目 Python 环境）：

```powershell
$env:KA_PYTHON_RUNTIME = 'D:\skill\CodeX-Asset-Batch-Tool\.venv\Scripts\python.exe'
$env:PYTHONDONTWRITEBYTECODE = '1'
node .scratch/season-gallery/t07-ui-server.mjs
# 另一终端依次执行；若进程启动受沙箱拦截，应走批准的执行流程。
node .scratch/season-gallery/t07-ui-check.mjs
node .scratch/season-gallery/t07-ui-lifecycle-check.mjs
node .scratch/season-gallery/t07-ui-capture.mjs
```

证据：`t07-ui-evidence.json`、`t07-ui-lifecycle-evidence.json`；截图为 `t07-ui-drawer.png`、`t07-ui-desktop.png`、`t07-ui-mobile.png`、`t07-ui-source-deleted.png`。截图呈现模拟图片，而非设计成品。

## 独立审查与范围

Standards 与 Spec 分别由独立只读代理审查完整功能差异，并补审 `be4c4f7` 和 `115bdb6`：Standards 硬规范违反 0、具有影响证据的维护问题 0；Spec 0 项发现。审查代理未冒称独立执行主代理提供的回归结果。末尾空行调整仅格式变化。

生产差异为 25 文件，397 行增删，低于计划的 30 文件/700 行。质量技能范围脚本对生产 numstat 快照通过；测试、验收脚本和文档另计。最终文档与证据提交的完整工作区视图覆盖暂存、未暂存和未跟踪文件，共 14 文件、3665 行已知增删，低于单独记录的证据预算 20 文件/10000 行；仅四张 PNG 提示二进制行数未知，均已逐张视觉检查。生产快照没有替代未跟踪文件检查。所有功能提交均可独立查看，未作历史重写。自建 4207 服务已停止，Vite 缓存与临时编辑文件已清理。
