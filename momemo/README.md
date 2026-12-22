# 墨忆 MoMemo — 记忆总线

> 造语：墨忆·留痕。落地路线第二位；技能分区第一个落地。

## 职责

1. **层级记忆**：软件 → 项目 → 记忆条目，全部可寻址；
2. **跨软件导入**：A 软件 X 项目的记忆导出/推送给 B 软件；墨枢就绪后可随任务一起派发；
3. **技能分区**：技能 = 程序性记忆，schema/版本/同步/导出安装（对接 `G:\14_skills`，沿用 owner 标记纪律）——后端接口（`momemo:skills-list` / `skills-install` / `skills-uninstall`）仍在，界面入口已统一到墨枢 MemorySkillsPanel，墨忆不再提供 SkillsView 页签；
4. **遗忘策略**：原始记录永不删，检索层衰减（频率×新近度），过期归档。

## 依赖

- 内核：`npm i file:../mokernel`；
- 存储：zvec（语义召回，集合 `memories-s3`）+ SQLite（元数据/时间线，sql.js WASM），数据在 `%APPDATA%\MoFamily\momemo\`（`MOMEMO_DATA_DIR` 可覆盖）；
- embedding：`onnx-community/bge-small-zh-v1.5-ONNX`（q8、512 维、CLS 池化 + L2 归一化，`allowRemoteModels=false`），模型文件放家族共享 `modelsDir()/embed`；
- 墨坊写回：`core/mofang-writeback.ts` 仍用 better-sqlite3（原生模块，需 `npm run rebuild:native`）；
- 密钥不归墨忆管（各软件本地自管）。

状态（2026-12-12 按代码核对）：**核心功能已实现**——采集（workbuddy / trae / qoder / mofang 四源，默认只开 workbuddy，其余在设置里手动开启）、存储/检索（zvec `memories-s3` + sql.js）、导出、技能同步（`installed-skills.json` 账本四态）、冲突仲裁、遗忘归档、WorkBuddy/墨坊写回、MCP（stdio 两工具 + 主进程内只读检索 HTTP 服务 127.0.0.1:31310）、MCP 配置只读发现、墨库只读集成（`momemo:kb-embed`）、三态主题、可中止采集与进度反馈、单页三列工作台（V18）。

2026-11-29 验证（历史记录）：类型检查通过、91/91 测试通过、构建通过，真实 Electron UI 16/16 项通过。

2026-12-12 静态计数：`tests/` 17 个文件、约 95 个用例（按环境 skip 的用例集中在 `e1` / `m4` / `workbuddy-memory` 三个文件）——静态计数，最新结果以 `npm test` / `npm run verify:ui` 为准。

正式安装包配置已就绪（`electron-builder.yml` + `scripts/build-win.mjs`）；`electron-builder` 已在 devDependencies 声明（2026-12-12 核对：本地已装 25.1.8），执行 `npm run dist` 生成并验证安装包。
