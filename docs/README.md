# 墨家族 · 文档库与开发规划

> 本站双重身份：**家族技术文档库**（docsify 零构建站点）+ **开发根规划说明**。家族所有源码收拢于 `G:\15_mofamily`（延续 G 盘 `N_类名` 编号体例：1_java → 14_skills → 15_mofamily）。
>
> 浏览方式：任意静态服务器指向本目录，例如 `npx docsify-cli serve` 或 `python -m http.server`，打开 `http://localhost:3000`。

## 产品地图

| 产品 | 定位 | 造语 | 状态 |
| --- | --- | --- | --- |
| 墨坊 MoForge | AI 编程工具（造器的工坊） | 墨坊·造器 | 已落地（源码在 `G:\1_java\...`，未迁入本根） |
| 墨桥 MoBridge | 免费模型接入的通路（翻译器 + 转发口） | 墨桥·通路 | 已落地（源码在 `G:\1_java\...`，未迁入本根） |
| 内核 mokernel | 家族统一内核 npm 包 @mofamily/kernel | — | 已实现（v0.1.0，六门导出；已被 6 款产品以 `file:../mokernel` 消费） |
| 墨枢 MoHub | 多 agent 调度驾驶舱（状态聚合、积分感知派发、对话直达） | 墨枢·统辖 | 已实现（三列工作台：三适配器聚合 / 余量感知派发 / 推荐 / 记忆包 / 模板 / 墨镜联动） |
| 墨忆 MoMemo | 记忆总线（项目记忆 + 技能分区 + 跨软件导入） | 墨忆·留痕 | 已实现（四源采集 / 语义检索 / 冲突仲裁 / 遗忘归档 / 写回 / MCP） |
| 墨库 MoKB | 知识图谱（文档分片、变更时间线、语义问答、关联图） | 墨库·藏识 | 已实现（多源扫描 / 分片 / 混合检索 / 图谱 / git 轨道 / 沉淀层 / MCP） |
| 墨镜 MoLens | 可观测性（跨 agent 调用审计与 token 统计） | 墨镜·洞观 | 已实现（v1.0：三源采集 / 账本 / 端点 / 清理；墨枢已消费） |
| 墨渠 MoChannel | 家族内容入口（视频/网页/文档来源 → 甄别 → 联网验证 → 文档 → 对接墨库） | 墨渠·引水 | M1–M4 核心链路已交付（文档：需求 v0.3 / 产品 v0.1 / 设计 v0.1 / 技能化与Agent设计 v0.5） |
| 家族 MCP 网关 mofamily-mcp | stdio 网关：从注册表发现在线产品，合并其 MCP 工具并命名空间化 | — | 已实现（做法记在《墨家族MCP接入规范》第 2 部分，接口见 `mofamily-mcp/src`） |
| deepagent | 墨坊家族的 Python 深度 agent 内核 | — | 实验中 |

> 状态列于 2026-12-12 逐产品与源码核对后更新。各产品文档中的接口名、目录结构、端点与环境变量以对应 `src` 为准；历史记录类文档（开发日志、修复登记、阶段报告）保持原样不回改。

## 开发根目录规划（独立项目制）

```
G:\15_mofamily\
  docs\                # 家族文档库（本站）
  mokernel\            # 统一内核（独立项目 → 发布为 npm 包 @mofamily/kernel）
  mohub\               # 墨枢 MoHub —— 多 agent 调度驾驶舱
  momemo\              # 墨忆 MoMemo —— 记忆总线（含技能分区）
  mokb\                # 墨库 MoKB —— 知识图谱
  molens\              # 墨镜 MoLens —— 调用观测审计
  mochannel\           # 墨渠 MoChannel —— 家族内容入口
  mofamily-mcp\        # 家族 MCP 网关（stdio，合并各产品 MCP 工具）
  scripts\             # 家族级联调与探针脚本
  20261208\            # 阶段报告归档（联调 / 走查 / 审查记录）
  （墨坊 moforge\、墨桥 mobridge\ 将来迁入时各新增一个子目录，互不影响）
```

现有产品暂不搬迁：墨桥在 `G:\1_java\front\2_my_project\MoBridge`，墨坊在 `G:\1_java\back\0_study\ai\jzWorkBuddy\ai-coding-tool-ts`——迁入 = 新增子目录，时机由用户定。

## 内核复用方式

- mokernel 独立立项，package 名 `@mofamily/kernel`（能力描述接口 / 适配器 SPI / 数据 schema / 进程间协议）；
- 各产品通过**本地 file 依赖**引用：`npm i file:../mokernel` —— 零基建、全本地、版本随内核升级可管；
- 后续若有跨机需求再评审私有 registry，不预先建设。

## 运行时数据根

`%APPDATA%\MoFamily\`（`registry\` 能力注册表分片目录——每产品写自己的 `<id>.json`，读侧聚合 + TTL 过滤；另有 momemo / mokb / molens / mochannel 等产品子目录与共享 `models\`）——家族数据集中才能互相发现，墨枢靠 registry 发现全家。

## 存储选型决议（2026-11-19）

- 语义召回：**zvec**（阿里开源嵌入式向量库，进程内零部署；WorkBuddy 已验证 `@zvec/zvec` 全链路）
- 结构化数据：**SQLite**（元数据、变更史、图谱关系边）——数据真源
- 图查询引擎：**DuckDB + DuckPGQ**（attach SQLite 直接查，零数据冗余；备选 RyuGraph）
- 不引入 neo4j；Kùzu 已被收购归档不采用

### 落地偏差与定案（2026-12-12 按代码回填）

- 本地 embedding 已定案：`onnx-community/bge-small-zh-v1.5-ONNX`（q8 量化、512 维、CLS 池化 + L2 归一化、推理禁联网），墨忆与墨库共用，模型放 `%APPDATA%\MoFamily\models\embed`。
- DuckDB 落地为**内存实例 + API 批量插入**后建 `PROPERTY GRAPH` 做两跳查询——Windows 上 attach kb.db 与 sql.js 原子写存在文件锁互斥；DuckPGQ 不可用时降级为 JS 邻接表 BFS 并如实标记 `engine: 'js-bfs'`。
- 关键词检索走 **zg CLI 子进程**（`@zvec/zvec-grep`，非内嵌依赖），索引建在各扫描源目录的 `.zvec-grep`（扫描时忽略），与数据目录下的 zvec 向量索引分开存放。
- SQLite 落地为 sql.js WASM（零 ABI）；墨忆的墨坊写回通道另用 better-sqlite3（需 `npm run rebuild:native` 保证 Electron ABI 一致）。

## 家族工程红线

1. **永不上云（最高红线）**：数据全本地、无遥测、无云同步、无账号体系、无强制联网。澄清：红线禁止的是**账号体系与数据上云**，不禁止软件正常功能所需的联网——连接 LLM API、上网抓取数据等出站请求均允许（凭据只存本机），只是任何数据不落地到远程服务器
2. 内核独立包：统一内核独立立项（`@mofamily/kernel`），各产品独立目录、`npm i file:../mokernel` 本地依赖（能力描述接口、适配器规范、数据 schema、进程间协议）
3. 独立安装包纪律（目标实体：墨坊、墨桥、墨枢、墨忆；墨库/墨镜模块化交付）
4. 写入目标纪律：条目带 owner 标记，摘除时只动自己的

## 目录规划决议（2026-11-19 v2：独立项目独立目录）

| 用途 | 位置 |
| --- | --- |
| 家族源码（开发根） | `G:\15_mofamily\`（每产品一个独立目录：mokernel/mohub/momemo/mokb/molens） |
| 统一内核 | `G:\15_mofamily\mokernel\` → npm 包 `@mofamily/kernel`，各产品 `npm i file:../mokernel` 引用 |
| 家族技术文档库（本站） | `G:\15_mofamily\docs\` |
| 家族运行时数据 | `%APPDATA%\MoFamily\`（registry.json + momemo/mokb/molens） |
| 技能库（墨忆技能分区对接） | `G:\14_skills\` |
| 图查询引擎 | DuckDB + DuckPGQ（attach SQLite 直接查；备选 RyuGraph） |

## 本站目录结构

```
docs\
  index.html          # docsify 入口
  _sidebar.md         # 全站导航
  family\design\      # 跨产品：生态蓝图、统一内核规范
  mokernel\           # 内核 需求/产品/设计/开发
  mohub\              # 墨枢 需求/产品/设计/开发
  momemo\             # 墨忆 需求/产品/设计/开发
  mokb\               # 墨库 需求/产品/设计/开发
  molens\             # 墨镜 需求/产品/设计/开发
  mochannel\          # 墨渠 需求/产品/设计/开发
  workbuddy\          # WorkBuddy（Java 接出方）需求/设计/开发/总结
  moforge\             # 墨坊（moforge-ts/java）需求/设计/开发/总结
  mobridge\           # 墨桥（Electron 模型接入）需求/设计/开发/总结
  deepagent\          # deepagent（Python agent 内核）总结
```

每个目录下的 `README.md` 为该目录的文档索引（自动生成）。
