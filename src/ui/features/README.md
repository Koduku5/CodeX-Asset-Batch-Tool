# 前端功能域

根 `App.tsx` 只挂载正式工作台。业务状态、控制器和视图已经按领域拆分：

- `workbench/`：应用组合层，以及项目、任务、Codex、阶段耗时控制器；监听页各区块是独立组件。它只通过 `prompt-studio-loader.tsx` 按需加载 Studio 外壳。
- `prompt-studio/`：提示词编剧域和抽屉装配层。`fields/` 管理字段与排序，`templates/` 管理基础模板，`routes/` 管理条件路由，`presets/` 管理预设与导入导出，`validation/` 管理单项 Prompt 检查。
- `generation/`：独立的出图执行域。`configuration/` 管理批次草稿和参考图库，`backends/` 管理内置与 Infinite Canvas API 后端，`controls/` 管理开始、暂停、继续与取消命令，`progress/` 管理任务状态。
- `pending-assets/`：待确认资产的分页模型、记录编辑器和确认对话框。

边界约束：

1. 组件不得直接拼 API 地址或调用原生命令；统一调用 `src/ui/services/` 适配器。
2. 领域状态与副作用放在对应 hook/controller，展示组件只接收经过校验的数据和回调。
3. 跨领域视觉原语放在 `src/ui/components/ui/`；业务组件不得反向依赖应用入口。
4. Prompt Studio 外壳只在用户首次打开时加载；入口 hover/focus 仅预取模块。四个标签页分别动态导入，未访问的模板、路由、验证和出图实现不进入启动包。
5. `generation/` 不得导入 `prompt-studio/` 或 `workbench/` 的实现。抽屉把当前预设转换为只读 `GenerationPromptSource`，Generation 不理解预设 Context、模板存储或路由实现。
6. Prompt Studio 子目录不得反向依赖 `prompt-studio-drawer.tsx`；跨域装配只发生在抽屉入口。
7. 通用资产 Catalog、数据类型、状态/空态原语和任务进度卡放在 `src/ui/lib/` 与 `src/ui/components/`，领域代码不从 Workbench 业务目录借用这些基础设施。
8. 新功能进入现有领域或建立新领域，不在 `App.tsx`、服务聚合器或单个页面中继续堆叠职责。

依赖方向：

```text
Workbench
  └─动态加载→ Prompt Studio drawer
                   ├─动态加载→ Templates / Fields
                   ├─动态加载→ Routes / Presets
                   ├─动态加载→ Validation
                   └─动态加载→ Generation

Prompt Studio preset
  └─只读 GenerationPromptSource→ Generation
```

## 2026-08-20 构建快照

以下数字只记录本轮重构前后结果，不是永久 CI 体积阈值：

| 产物 | 原始体积 | gzip 体积 |
| --- | ---: | ---: |
| 重构前主业务包 | 480.28 kB | 136.97 kB |
| 重构后主 entry | 284.29 kB | 80.56 kB |
| Prompt Studio 外壳 chunk | 38.98 kB | 13.79 kB |
| Generation chunk | 67.34 kB | 19.77 kB |
| Routes chunk | 54.16 kB | 16.09 kB |
| Templates chunk | 10.48 kB | 4.37 kB |
| Validation chunk | 8.29 kB | 3.48 kB |

主 entry 相对基线原始体积下降约 40.8%，gzip 体积下降约 41.2%。Studio 外壳、Generation、Routes、Templates 和 Validation 均已形成独立按需 chunk。
