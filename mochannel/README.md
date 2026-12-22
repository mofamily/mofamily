# 墨渠 MoChannel — 家族内容入口

> 造语：墨渠·引水。渠者，引外部内容之水入墨库之田。

## 职责

1. **来源接入**：视频 / 网页 / 文档（按内容类型适配，站点只是实例）；分享链接为主入口，登录态凭据只存本机（凭据管理尚未实现，见「状态」）；
2. **甄别与决策门**：agent 判别有用/消遣 + 提取知识点 + 官网候选，用户同意前零副作用；
3. **联网验证**：免费无限制的开源检索方案（默认 DuckDuckGo，`MOCHANNEL_SEARCH_PROVIDER=searxng` 切到自建 SearXNG），结论三态标注（已验证/未验证/存疑）；
4. **产物双出口**：有用 → 墨库扫描源自动入库（frontmatter owner=mochannel）；消遣 → 本地留档不进墨库。

## 依赖

- 内核：`npm i file:../mokernel`（家族接口统一走内核 `familyApi`，端口与令牌由内核 registry 发现，墨渠不配 base_url / key）；
- agent：墨渠对接的是 agent，不直接对接墨桥（2026-12-12 用户定案：墨桥只是给 agent 用的模型通路，墨渠需要的是 agent 的分析能力）。目前由墨坊提供——技能运行器调 `mofang.chat`，墨坊没运行 / 没回应时任务如实失败并留下这条记录，可点「重新甄别」，不回落别的通道（`src/core/skills/runner.ts`；守卫测试 `tests/agent-docking.test.ts`）；WorkBuddy / Qoder / Trae / DSH 等其它 agent 的接入方式待定（候选做法见 `docs/mochannel/design/技能化与Agent设计.md` 第十五节；设置里的「外部 Agent MCP」一节目前只能保存配置，管线没有接通，界面上标着「还没接通」）；
- 外部工具：yt-dlp / ffmpeg / faster-whisper / PaddleOCR 连同嵌入式 Python 与模型**随安装包提供，运行时不联网下载**（`src/core/tools.ts`）；
- 沉淀：墨库（扫描源指向出口目录下的 `out\`；出口目录默认 `%APPDATA%\MoFamily\mochannel\`，可在设置里改 `outboxDir`，改后自动重新注册扫描源）；
- 数据：`%APPDATA%\MoFamily\mochannel\`（可用 `MOCHANNEL_DATA_DIR` 覆盖）。

## 状态

> 2026-12-12 核对：以下按现行代码（`mochannel/src`、`mochannel/tests`、`package.json`）逐条核对。

**M1–M4 核心链路已交付**：网页/本地文档/视频文本化（平台字幕→旁挂字幕→本地 ASR）、技能化甄别与验证、用户决策门、同类型批量串行、联网三态验证、墨坊梳理（`mofang.refine` + 「一个数据源一个会话」）、Markdown/HTML 双格式与引用 sidecar，以及本机 Bearer HTTP 接入/查询端点。

运行前置：墨坊要在运行，甄别才有人做；墨坊没运行或没在限定时间内返回时任务如实失败，启动墨坊后点「重新甄别」即可（用已经取到的正文，不用重新接入来源）。联网验证这一步先看墨坊在不在（墨坊未运行时验证记 `skipped`，知识点保持未验证）。视频下载/转写、图片识别、PDF 与 .docx 解析都用随安装包提供的工具运行环境，不静默安装、不联网下载；缺失时如实报错，可改用环境变量 `MOCHANNEL_YTDLP` / `MOCHANNEL_FFMPEG` / `MOCHANNEL_ASR_COMMAND`（JSON 字符串数组）/ `MOCHANNEL_OCR` 指向自己已装好的工具。没有知识点或墨坊梳理没成功时保留原知识点与验证结果，不阻塞交付。凭据管理尚未实现（M1.1）：当前登录态只支持用 `MOCHANNEL_YTDLP_COOKIES` 指定 cookies 文件。本机 HTTP 端点默认端口 31340（被占用时在 31340–31359 顺延），登记能力 `content-ingest` + `channel-query`；端点没起来时如实登记 port 0 与空能力。需求/设计文档见 `docs/mochannel/`。

界面（2026-12-12 用户定案）：两列工作台——左栏「来源接入」「产物出口」，右侧一张主卡用页签切换「当前任务 / 任务轨迹」；页面和栏都不滚动，滚动条只属于每张卡片的内容区；执行日志默认收起、点开才展开；决策门四个操作（采纳 / 改判 / 重新甄别 / 拒绝），知识点可勾除、改文字、手动补；设置是弹窗 + 左侧分类（通用 / 产物 / AGENT / 系统）。

## 开发

```bash
npm install        # 依赖由用户执行（家族 P-02 红线）
npm run dev        # 开发调试
npm run typecheck  # tsc 门禁
npm test           # node:test（不依赖 Electron）
npm run build      # .vue 编译门禁（tsc 抓不到 .vue 错——墨库 R2-8 教训）
```
