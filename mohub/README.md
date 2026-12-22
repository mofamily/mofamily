# 墨枢 MoHub — 多 agent 调度驾驶舱

> 造语：墨枢·统辖。落地路线第一位。

## 职责

1. **状态聚合**：不逐个打开各 agent 软件就知道谁在哪个项目做了什么、进行中/已完成；
2. **积分感知调度**：积分少的干轻活（梳理提交信息）、积分多的干重活（复杂开发）——任务分发的成本路由；
3. **对话直达派发**：在墨枢里对话，指令直接发送给对应软件执行（参考 DSH Super Agent 开源实现）。

## 依赖

- 内核：`npm i file:../mokernel`；
- 通路：**没有内建通路模块**——`mohub/src` 下无 `mobridge` 子目录，也没有任何墨桥 admin API 调用（源码仅注释提及）；墨桥仍是独立软件（截至 2026-12-12）；
- 数据：能力登记走**分片目录** `%APPDATA%\MoFamily\registry\<id>.json`（每产品一片，无锁），墨枢写 `registry\mohub.json`；v1 只用它发现墨镜（`service/molens-bridge.ts`），**未做全家软件卡片页**；
- 本机 HTTP 服务：墨枢自带（`service/http.ts`），顺序占用 `127.0.0.1:31300–31319`，**listen 成功后**才把真实端口写进 `registry\mohub.json`（不再登记 `port: 0`）；Bearer 令牌落 `%APPDATA%\MoFamily\mohub\token`（0600）。

状态：**桌面三列工作台已实现**（左 TargetRail / 中工作页面 / 右 DispatchPane；三适配器状态与会话聚合、余量三档、积分感知派发拦截（IPC+HTTP+渲染层三层）、智能推荐（仅经 IPC 暴露）、WorkBuddy/墨坊派发、看板（含轮转）、记忆包、任务模板、墨镜健康联动、记忆/技能面板、三态主题、破坏性确认（派发确认弹窗、模板删除 popconfirm、技能卸载 popconfirm））。尚未完成：Qoder 派发（`dispatchChannels: []`）、IDE globalStorage 会话格式、墨桥管理页内建、打包发布链路（待确认）。

> 2026-12-12 核对：本 README 状态与依赖对照 `mohub/src`、`mohub/tests`、`mohub/package.json` 静态核对；本轮未运行构建与测试（测试规模：9 个文件、约 50 个用例，静态计数，最新结果以 `npm test` 为准）。

> AI生成
