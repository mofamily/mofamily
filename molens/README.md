# 墨镜 MoLens — 调用观测审计

> 造语：墨镜·洞观。落地路线第四位（v1 几乎零成本）。

## 职责

跨 agent 调用审计：谁在什么时候用了哪个渠道的模型、token 花了多少、失败率如何。

## 数据源

- **已落地三源**：① 墨桥转发口 inbound JSONL（`inbound\` 下每个一级子目录即数据源名，所有经墨桥的调用都在过账）；② 墨坊 `~/.mofang\sessions.db` 的 `usage_stats` 累计值（墨镜取差额入账，负差额不造事件）；③ DSH `~/.dsh\dsh-usage\usage-ledger.json` 日聚合；
- 待办：WorkBuddy status.json、Qoder 自有格式等其他 agent 的会话/日志存储适配——又是适配器的活。

## 依赖

- 内核：`npm i file:../mokernel`；
- 数据：`%APPDATA%\MoFamily\molens\`（调用账本）。

状态：**v1.0 主体齐，M1-M4 全部落地**——三源采集（墨桥 inbound JSONL + 墨坊 SQLite 差额 + DSH 日聚合）/四维聚合与 p50/p95/失败分类/账本端点（`GET /ledger/health`、`GET /ledger/summary`，Bearer+信封）/清理策略（预览确认 + 6h 自动）/负差额防护/事务写入；界面为三列工作台（左 rail 五视图：总账/渠道/明细/失败/设置）。**T3.3 墨枢侧消费已落地**（`mohub/src/service/molens-bridge.ts` 经 registry 发现墨镜 → `dataDir\token` 取 Bearer → 拉 `/ledger/health?windowHours=24`，degraded → 派发建议降权 tight）。测试规模：7 个文件约 32 个用例、`scripts/verify-ui.mjs` 正常流程约 25 项检查（均为静态计数，本轮未运行，最新结果以 `npm test` 为准）。墨桥薄钩子已接入（墨桥侧测试数文档记载不一，待确认）。

> 2026-12-12 核对：本 README 对照 `molens/src`、`molens/tests`、`molens/scripts/verify-ui.mjs` 与 `mohub/src/service/molens-bridge.ts` 静态核对。

> AI生成
