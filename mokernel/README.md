# @mofamily/kernel — 墨家族统一内核

> 独立项目，发布为 npm 包 `@mofamily/kernel`，被家族各产品以 `npm i file:../mokernel` 本地依赖引用。

## 职责（七门导出）

导出面以 `src/index.ts` 为准，家族各产品只从根入口 import（`package.json` 的 `exports` 只有 `"."` → `dist/index.js` + `dist/index.d.ts`）；`src/index.ts` 头部注释仍写「六门」（代码注释未同步），实际导出以 export 语句与本文为准：

1. **capability**：能力描述与注册表——`defineCapability`、`register` / `heartbeat` / `unregister` / `list` / `registryEntriesDir`（注册表为分片目录 `%APPDATA%\MoFamily\registry\<id>.json`，无锁分片 + 分片锁 + TTL 默认 90s）、`FAMILY_CAPABILITIES`、`resolveCapability`；
2. **adapter**：`FamilyAdapter` SPI 类型（`ProbeResult` / `SessionSummary` / `AgentStatus` / `DispatchCommand` / `DispatchOutcome` / `WriteResult`）；
3. **schema**：`MemoryEntry` / `MemoryPack` / `SkillPack` / `CallEvent` / `GraphNode` / `GraphEdge` 及各自 `normalizeXxx()`，常量 `SOFTWARE` / `OWNER` / `SCHEMA_VERSION`；
4. **ipc**：本机端口 + Bearer 令牌 + 版本信封——`envelope` / `verifyEnvelope` / `newToken` / `bearerOf` / `tokenEquals` / `FamilyError`，跨产品调用 `familyRequest` / `familyCall`，接口契约 `FAMILY_API` / `familyApi` / `familyStatus`；
5. **fs**：`atomicWrite` / `acquireProcessLock`、owner 纪律（`withOwner` / `pruneByOwner` / Markdown owner 区块读写）、路径解析（`familyRoot` / `productDir` / `modelsDir` / `registryDir` / `skillsRoot` / `pathWithin`）、探测（`probeDir` / `probeProcess`）；
6. **log**：结构化日志 `createLogger`（注入式 sink、敏感字段脱敏、子作用域）；
7. **agent**：MCP 接入规范（2026-12-20 新增，`src/agent/mcp-spec.ts`）——常量 `MOFAMILY_MCP_PROTOCOL_VERSION`（'2025-06-18'）/ `MOFAMILY_MCP_REQUIRED_METHODS`（initialize / tools/list / tools/call）/ `MOFAMILY_AGENT_INFO_TOOL` / `MOFAMILY_AGENT_RUN_TOOL` / `MOFAMILY_AGENT_STEPS`（analyze / verify / source / refine / chunk），函数 `isMofamilyAgentStep` / `isMofamilyAgentRunInput` / `mofamilyToolName` / `splitMofamilyToolName` / `parseMofamilyAgentInfo` / `parseMofamilyAgentRunResult`，类型 `MofamilyAgentStep` / `MofamilyAgentInfo` / `MofamilyAgentRunRequest` / `MofamilyAgentRunInput` / `MofamilyAgentRunResult`；只有常量、类型与校验函数，不带进程与网络代码。规范正文：`docs/family/design/墨家族MCP接入规范.md`（v1.0）。

状态：**已实现 v0.1.0**（2026-12-23 按 `mokernel/src`、`tests` 静态核对，未运行 npm test）。文档：[需求](file:///G:/15_mofamily/docs/mokernel/requirements/需求文档.md) / [产品](file:///G:/15_mofamily/docs/mokernel/product/产品文档.md) / [设计](file:///G:/15_mofamily/docs/mokernel/design/设计文档.md) / [开发](file:///G:/15_mofamily/docs/mokernel/dev/开发文档.md)。

测试：`tests/` 9 个文件、80 个用例（静态计数；含 2026-12-20 新增的 `tests/mcp-spec.test.ts` 7 条，`fs.test.ts` 的权限用例在 win32 跳过；最新结果以 `npm test` 为准）。

## 许可与声明

- 许可：[MIT](./LICENSE)
- 免责声明：[DISCLAIMER.md](./DISCLAIMER.md)
- AI 声明：[AI.md](./AI.md)

三个文件都在包根目录（`mokernel/LICENSE`、`mokernel/DISCLAIMER.md`、`mokernel/AI.md`），并列入 `package.json` 的 `files`，随包一起发布。

名称与标识：墨家族 / MoFamily、@mofamily 等名称与标识不随代码授权；二次开发或商业发行请使用不同名称，并保留本项目的版权声明。
