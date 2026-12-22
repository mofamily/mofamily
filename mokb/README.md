# 墨库 MoKB — 知识图谱

> 造语：墨库·藏识。落地路线第三位，与墨忆共享"收集→分片→索引→检索"内核。
> 文档状态：**2026-12-12 已按 `mokb/src` 当前代码逐项核对**（此前文档停留在 2026-11-19）。

## 职责（需求四件套）

1. **分片归档**：文档/文件内容分片、知识归档；
2. **问答式检索**：告诉我当时是哪个需求、做过哪些变更、最新结果是什么；
3. **路径直达**：结果带原始文件路径，点击直接打开；
4. **关联图谱**：可视化查看需求/变更/文档之间的关联关系。

关键洞察：文档的 git 历史可作为变更归因的补充线索——但**墨库变更时间线只由快照 diff 产生**（`timeline` 表，事件 created/updated/removed）；**git 提交历史走独立轨道**（`git_commits` 表 / `kb_git_history` 工具 / `/api/git-history`，不写 timeline，开库时会清理历史遗留的 `git:%` 事件；V21 口径）。

## 依赖

- 内核：`npm i file:../mokernel`（`@mofamily/kernel`）；
- 分片：墨库**自研分片器** `core/chunks.ts`（md 按标题、代码按顶层定义块、json/yaml 按顶层 key、其余按段落；确定性、可回溯原文行号）；默认入片白名单只有 `.md`/`.txt`（`core/kb-settings.ts` `DEFAULT_CHUNKING.extensions`），其余格式由用户在设置里自行开启；
- 关键词检索：zg 是 **CLI 子进程、不是内嵌依赖**（`core/zg.ts`：契约锁定 0.3.1，Windows 走 `cmd.exe /c zg`，未安装时提示 `npm i -g @zvec/zvec-grep`）；zg 索引建在**各源目录**的 `.zvec-grep`（扫描默认忽略），不在数据目录；
- 语义召回：zvec 跨源统一向量索引（集合 `kb-chunks-v1`，HNSW/COSINE，512 维，prefix 标量过滤，存数据目录 `vectors/`）+ 本地 embedding `onnx-community/bge-small-zh-v1.5-ONNX`（q8，CLS 池化 + L2 归一化，推理不联网）；向量路不可用时**如实降级**为纯关键词检索；
- 存储：数据真源 SQLite（`kb.db`，sql.js WASM，位于 `%APPDATA%\MoFamily\mokb\`），共 12 张表；
- 图查询：**DuckDB + DuckPGQ**（内存实例 + API 批量插入——Windows 上 attach SQLite 文件因文件锁互斥不可行；`CREATE PROPERTY GRAPH` + `GRAPH_TABLE` 一跳/两跳）；代码中**没有 openCypher**；DuckPGQ 不可用时降级 JS 邻接表 BFS 并如实标记 `engine: 'js-bfs'`；
- 图谱可视化：前端力导向图渲染（不引入 neo4j）；
- **代码引用但未在 package.json 声明**：`zod`（`src/mcp/server.ts` 直接 import）——本次核对未改动 package.json。

## 默认扫描源

默认只有**一个**源 `G:\15_mofamily\docs`（`MOKB_DOCS_ROOT` 可覆盖；`core/kb-settings.ts` 的 `DOCS_ROOT_DEFAULT`）。各项目 docs 与 `G:\14_skills` **不在默认清单里**，由用户在「源」面板自行添加（追加源 `prefix=name`，doc_path = `<prefix>/<相对路径>`；源可以是目录，也可以是单个文件）。

## 当前能力（2026-12-12 按代码核对）

- **V17 多源**：多扫描源（名称/根目录/忽略规则/启停/路径前缀）+ 逐源 zg 索引与查询（`core/zg.ts` `zgIndexAll`/`zgQueryAll`）；
- **V19 工作台**：单页三栏工作台——左栏源面板、中栏探索区三 tab（列表=问答检索 / 图谱 / 时间线）、右栏浏览/详情、顶部全局设置抽屉；**没有独立"项目"页**，项目以图谱枢纽节点 `project:<name>`（kind=dir）呈现；
- **V21 git 轨道与受管目录**：git 版本历史独立成轨（`core/git-history.ts`，写 `git_commits` 表）+ 受管目录版本提交（`core/managed-repo.ts`：入库批次结束即提交、手动打标提交；外部目录一律只读）；
- **V22 向量与近似重复**：跨源统一向量索引（`core/vector-index.ts`）+ RRF(k=60) 混合检索（`core/hybrid-search.ts`）+ 近似重复族（`core/near-duplicate.ts`、`core/enrichment.ts`）；
- **V23 沉淀层**：家族沉淀通道 `POST /api/deposit`（`core/deposit.ts` + `service/server.ts`），幂等 + 跨产品分家 + 沉淀账本 `deposits` 表；
- **内容实体与副本去重**：`core/content-entity.ts`（文件级 sha1 + 分片级归一化 sha1 → 实体 + 副本清单，图谱 `duplicate-of` 边）；
- **墨忆桥**：`core/memo-bridge.ts`（只读访问 momemo memory.db 的记忆门面，`/api/memo-search`）；
- **MCP**：自建 stdio server（`@modelcontextprotocol/sdk`，`src/mcp/server.ts`），7 个工具——kb_search / kb_graph / kb_timeline / kb_stats / kb_duplicates / kb_git_history / kb_near_duplicates；服务在线走 HTTP，离线只读快照；
- **service**：可作为墨忆拉起的独立 Node 子进程（端口默认 31320，被占时 31320–31339 顺序探测，`MOKB_SERVICE_PORT` 可覆盖，**实际端口以 registry 为准**）；Electron 壳内也会起同一 HTTP 服务，渲染层本地走 IPC、远程壳走 HTTP；答案组装在 `core/answer.ts`。

## 环境变量

| 变量 | 作用 |
|---|---|
| `MOKB_DOCS_ROOT` | 覆盖默认扫描源根目录 |
| `MOKB_DATA_DIR` | 覆盖数据目录（测试/隔离；被设置时不写生产 registry） |
| `MOKB_SERVICE_PORT` | service 起始端口（默认 31320） |
| `MOKB_DUCKPGQ_EXTENSION` | 指定 duckpgq 扩展文件路径 |
| `MOKB_DEV_URL` | 壳开发态加载的渲染层 URL |
| `MOKB_BRIDGE_ASSERT` | `=1` 时打印 preload 桥就位（冒烟证据） |
| `MOFAMILY_MCP_NODE` | MCP 子进程用的 Node 可执行文件 |

端点（除 `/api/scan`、`/api/search`、`/api/timeline` 等既有端点外）：`/api/health`、`/api/agent-status`、`/api/vector-status`、`/api/near-duplicates`、`/api/reindex-vector`、`/api/managed-repo/status`、`/api/managed-repo/commit`、`/api/deposit`、`/api/git-history`、`/api/duplicates`、`/api/copies`、`/api/filters`。

## 状态

状态：**核心功能已实现并验证**（文档分片、增量/全量扫描、取消与持久化、检索与路径直达、变更时间线、关联图谱、MCP、墨忆桥、需求识别、git 独立轨道、受管目录、内容实体、跨源向量与近似重复、家族沉淀层）。

测试：`tests/` 共 **17 个文件**。开发文档 V23.5（2026-12-12）记录的用例数为 **127**——本次核对**未运行测试**，也未完成全量静态计数（grep 被结果上限截断），**最新结果以 `npm test` 为准**。历史文档里的"87 测试通过"是 V21 时点的数字，已过时。

其他（历史记录，本次未复验）：扫描持久化写放大已有专项测试，独立 service 已预编译为普通 JavaScript，系统 Node 与 Electron Node 启动均通过；墨忆真实 Electron 嵌入验证 16/16 项通过，iframe 令牌不进入 URL。正式安装包配置已就绪（`electron-builder` 已在 devDependencies 声明），执行 `npm run dist` 生成并验证安装包。

> AI生成
