# @mofamily/kernel — 墨家族统一内核

> 独立项目，发布为 npm 包 `@mofamily/kernel`，被家族各产品以 `npm i file:../mokernel` 本地依赖引用。

## 职责（六门导出）

导出面以 `src/index.ts` 为准，家族各产品只从根入口 import（`package.json` 的 `exports` 只有 `"."` → `dist/index.js` + `dist/index.d.ts`）：

1. **capability**：能力描述与注册表——`defineCapability`、`register` / `heartbeat` / `unregister` / `list` / `registryEntriesDir`（注册表为分片目录 `%APPDATA%\MoFamily\registry\<id>.json`，无锁分片 + 分片锁 + TTL 默认 90s）、`FAMILY_CAPABILITIES`、`resolveCapability`；
2. **adapter**：`FamilyAdapter` SPI 类型（`ProbeResult` / `SessionSummary` / `AgentStatus` / `DispatchCommand` / `DispatchOutcome` / `WriteResult`）；
3. **schema**：`MemoryEntry` / `MemoryPack` / `SkillPack` / `CallEvent` / `GraphNode` / `GraphEdge` 及各自 `normalizeXxx()`，常量 `SOFTWARE` / `OWNER` / `SCHEMA_VERSION`；
4. **ipc**：本机端口 + Bearer 令牌 + 版本信封——`envelope` / `verifyEnvelope` / `newToken` / `bearerOf` / `tokenEquals` / `FamilyError`，跨产品调用 `familyRequest` / `familyCall`，接口契约 `FAMILY_API` / `familyApi` / `familyStatus`；
5. **fs**：`atomicWrite` / `acquireProcessLock`、owner 纪律（`withOwner` / `pruneByOwner` / Markdown owner 区块读写）、路径解析（`familyRoot` / `productDir` / `modelsDir` / `registryDir` / `skillsRoot` / `pathWithin`）、探测（`probeDir` / `probeProcess`）；
6. **log**：结构化日志 `createLogger`（注入式 sink、敏感字段脱敏、子作用域）。

状态：**已实现 v0.1.0**（2026-12-12 按 `mokernel/src` 核对）。文档：[需求](file:///G:/15_mofamily/docs/mokernel/requirements/需求文档.md) / [产品](file:///G:/15_mofamily/docs/mokernel/product/产品文档.md) / [设计](file:///G:/15_mofamily/docs/mokernel/design/设计文档.md) / [开发](file:///G:/15_mofamily/docs/mokernel/dev/开发文档.md)。

测试：`tests/` 8 个文件、约 73 个用例（静态计数，最新结果以 `npm test` 为准）。

## 许可与声明

- 许可：[MIT](./LICENSE)
- 免责声明：[DISCLAIMER.md](./DISCLAIMER.md)
- AI 声明：[AI.md](./AI.md)

名称与标识：墨家族 / MoFamily、@mofamily 等名称与标识不随代码授权；二次开发或商业发行请使用不同名称，并保留本项目的版权声明。
