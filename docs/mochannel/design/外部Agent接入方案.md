# 墨渠 MoChannel 外部 Agent 接入方案（已批准 · 可交接执行）

> 版本 v1.0 · 记录时间 2026-12-20 12:32:49 · 状态：已批准，执行中
> 用途：这是完整的执行依据，任何 agent 接手都能照着做，不依赖对话上下文——**从第八节「进度」里第一个没勾的任务继续**。
> 依据：用户 2026-12-12、2026-12-20 的定案（第一节）；《墨家族生态扩展蓝图》；《技能化与Agent设计》v0.6 第十五节。

## 〇、给接手的 agent：怎么用这份文档

1. 先读第一到第四节（定案、红线、现状、设计），再按第五节逐项做。
2. 动手前先跑四道门禁拿基线（第六节），并看一眼相关文件的改动时间——别的 agent 可能刚改过。
3. 每完成一项，到第八节把对应行改成「已完成」并写完成时间；一期、二期、三期各有一次「自审」，自审完才能进下一期。
4. 拿不准的事不要猜：写进第八节的备忘，继续做不依赖它的事。
5. 全部做完后才请用户测试（用户 2026-12-20 定案），中途不要停下来等用户。

## 一、用户定案

1. **墨渠对接 agent，不直接对接墨桥**（2026-12-12）。墨桥只是给 agent 用的模型通路；墨渠需要的是 agent 的分析能力，以及后续 agent 的分片能力。
2. **墨家族来定义 MCP 服务接口**（2026-12-20）。外部 agent 可以适配（按家族规范实现），也可以接进来；将来做大了，别人照家族的定义接。
3. **接入方式都做，接入时选对应的方式**（2026-12-20）。共四种，见第四节。
4. **墨渠默认用墨坊**（2026-12-20）。墨坊是内置 agent，所有要「想」的步骤默认由它处理；外部 agent 是可选项。
5. **出错时告知用户，由用户决定**（2026-12-20）：是重新调用这个 agent，还是换一个。不自动重试，不自动换。
6. **真实联调可以用日日新（SN）账号**（2026-12-20）：各 agent 里都已集成，可以实际运行 Qoder 命令行和 DSH。
7. **三期连续做**（2026-12-20）：每期做完先自审一遍再进下一期；全部完成后才让用户介入测试。
8. **计划写进文档**（2026-12-20）：这份文档就是为此而写，方便余额不足时由别的 agent 接手。

## 二、红线与家规（必须遵守）

- **git 与依赖**：`git add / commit / push` 和 `npm install` 由用户执行，AI 不做。本方案不新增任何 npm 依赖。
- **文档**：文档放 `G:\15_mofamily\docs\`，不放代码仓库（README 除外）。新增文档后更新该目录的 `README.md` 索引，并确认 `docs/_sidebar.md` 覆盖到位（按目录列的条目会自动带上新文件）。文档和日志里的时间记到秒。
- **界面**：交互组件一律用 naive-ui，并且要逐个引入（漏引入不报错，但整块不渲染）；三态主题；页面和栏都不滚动，滚动条属于每张卡片的内容区；主操作按钮固定在卡片底部。界面文案不用开发者术语，状态口径要如实。本方案的界面草图已随方案批准，照着做；要改形态需再请用户拍板。
- **安全**：永不上云；令牌不打印、不写到别处；启动子进程不走 shell；隔离测试的环境变量从参数传入，不读外层 `process.env`，不写生产注册表。
- **墨桥项目只读借用**，不往里写。
- **工具上的坑**（本机实测）：
  - Git Bash 下 `node -e`、heredoc 会吃掉反引号、模板字符串、中文、反斜杠。含这些内容的脚本一律用写文件的方式落成 `.tmp-verify/*.cjs` / `*.mjs` 再执行。
  - 改文件前必须先读；shell 里中文输出容易乱码，把输出写进文件再读。
  - 文件名含中文时直接写名字可能找不到，用通配符（`docs/family/design/*规范.md`）。
  - `.vue` 不在类型检查覆盖内，界面问题只能靠 `npm run verify:ui` 和逐张看截图发现。
  - 界面里的响应式对象不能原样递交给 preload（报 `An object could not be cloned`），先摊成纯对象，数组也要重新拷一份。

## 三、现状事实（2026-12-20 实查）

### 墨渠（`G:\15_mofamily\mochannel`）

- 技术栈：Electron + electron-vite + Vue3 + Naive UI + sql.js + `@mofamily/kernel`（`file:../mokernel`）。
- 基线（2026-12-20 11:16:01）：类型检查 0 错误、单测 113 条全过、构建通过、界面自检 557 项全过。
- **请 agent「想」的入口只有两处**：
  - `runSkillStep`（`src/core/skills/runner.ts`）：甄别（`src/core/llm.ts` 的 `analyze`）、联网验证（`src/core/verify.ts` 的 `verifyTaskPoints`）、取正文（`src/core/skills/source-agent.ts`）都走它，现在只调墨坊。
  - 内容梳理（`src/core/agent.ts` 的 `refineWithMofang` / `refineWithSession`）：用的是墨坊专用接口，没有写成技能。
- 技能（`src/core/skills/registry.ts`）：`mochannel.screen` 1.0.0、`mochannel.verify` 1.0.0、`mochannel.source-agent` 1.1.0。
- **已有的半成品**（本方案要替换）：`src/core/agent-mcp.ts`（MCP 客户端，写死调名为 `chat` 的工具，30 秒超时，不支持中止）、数据表 `agent_mcp_servers`、主进程通道 `mochannel:agent-mcp-list/save/delete/tools/call`、preload 的 `agentMcpList/Save/Delete/Tools/Call`、设置页「外部 Agent MCP」一节（已标「还没接通」）。
- **子进程工具**：`src/core/tools.ts` 的 `runProcess(command, args, { signal, timeoutMs, extraPathDirs, extraEnv })`，返回标准输出；不支持往子进程喂标准输入；Windows 上用 `taskkill /T /F` 结束整棵进程树。
- **管线**（`src/core/pipeline.ts`）：状态机 queued→extracting→analyzing→gating→verifying→refining→generating→done/failed/stopped；串行队列；任务停在决策门时让出队列位（`RunJob.release`、`finishRound`，按「轮次」认领）；`reanalyze` 重新甄别。
- **数据**（`src/core/store.ts`）：sql.js；建表语句每次打开都执行（`CREATE TABLE IF NOT EXISTS`），加列在 `migrate()` 里用 `PRAGMA table_info` + `ALTER TABLE`。
- **HTTP 端点**（`src/core/http-api.ts`）：只绑 127.0.0.1，默认 31340 起（占满顺延 19 个），Bearer 令牌在 `<数据目录>/token`。现有路由：`GET /channel/health`、`POST /channel/ingest`、`GET /channel/tasks`、`GET /channel/tasks/:id`、`GET /channel/references/:id`。请求体上限 64KB。
- **设置**：`settings.json`（关闭行为、产物出口、墨坊工作目录、模型快照），走「草稿 → 保存设置」统一落盘。
- **界面**：`src/renderer/src/App.vue`（两列工作台）、`SettingsModal.vue`（设置弹窗，左侧分类 + 右侧内容 + 底栏）。
- **自检**：`scripts/verify-ui.mjs` + `scripts/ui-harness/{main,preload,fixture}.cjs`，先 `npm run build` 再跑；截图在 `.tmp-verify/ui-shots/`。夹具场景：gating、zeropoints、failed、manycalls、busy、empty、running、failedafterrun、stoppedafterrun、done、toolmissing。
- **测试夹具**：`tests/support/fake-mofang.ts`（假墨坊登记、`chatOk`、`healthOk`）；`tests/pipeline.test.ts` 的 `fixture` / `mofangFetch` / `scriptedMofang`；`tests/agent.test.ts` 有真实回环 HTTP 的假对端；`tests/core-regress.test.ts` 有真实子进程的用例。
- **守卫测试**：`tests/agent-docking.test.ts`（源码里禁止出现对墨桥模型口的调用和「墨桥兜底」类说法；要求每个技能声明 `mofang.chat`；断言三种墨坊失败文案与 `agentReady` 的三种结果）；`tests/boundary.test.ts`（preload 动作白名单，现有 30 个）。

### 家族

- **MCP 网关**（`G:\15_mofamily\mofamily-mcp\src`）：`runtime.ts` 是核心（读注册表 → 启动声明了 MCP 入口的产品的 MCP 服务 → 把工具改名为 `<产品>.<工具>` → 转发调用），`gateway.ts` 是 stdio 壳，`mcp-client.ts` 是极简客户端，`index.ts` 是入口。**启动时扫描一次注册表，之后不刷新**。至今没有独立文档。
- **产品声明 MCP 入口的做法**（墨忆、墨库）：能力登记里加 `mcp: { command, args }`，命令用 `node`，参数是 `['--experimental-strip-types', <src/mcp/server.ts 的绝对路径>]`。MCP 进程不直接开产品数据库，通过 `familyApi` 走产品的 HTTP。
- **墨枢**（`G:\15_mofamily\mohub\src\service`）：HTTP 服务 127.0.0.1:31300 起。`POST /api/dispatch`（入参 `{ software, command: { project, instruction } }`）只返回「已送达」，拿不回结果，且需要桌面宿主；`/api/mcp/tools`、`/api/mcp/call`、`/api/mcp/status` 是内嵌的网关运行时；`/api/probes` 列各软件探测结果。适配器：WorkBuddy 支持深链和剪贴板，墨坊支持剪贴板，Qoder 只读、没有派发通道。
- **内核**（`G:\15_mofamily\mokernel`）：跨产品接口都声明在 `src/ipc/contracts.ts`（`FAMILY_API` 与 `familyApi`）。产品通过 `dist/` 使用内核，所以**改了内核源码要运行 `npm run build`** 才生效。`src/adapter/types.ts` 的 `FamilyAdapter`（v0.2 冻结）里 `dispatch` 只送达。本方案不改这些既有内容。
- **蓝图**第八节第 5 条：派发通道分两级，v1 是调起软件投放指令，v2 是命令行/headless 派发。

### 本机

- Qoder 命令行：`C:\Users\jz\.qoder\bin\qodercli\qodercli`。帮助信息显示支持 `-p`（打印回答后退出）、`--system-prompt`、`--output-format`、`--input-format`、`--tools ""`（禁用工具）、`--no-session-persistence`、`-w`（指定工作目录）。
- DSH：`D:\Repository\npm\npm_global\dsh`。帮助信息显示 `dsh headless "任务"` 答完即退出。
- WorkBuddy、Trae 不在 PATH 里（分别是桌面程序和 IDE）。
- 两个工具里都已集成日日新账号，可以实际运行。

## 四、设计

### 墨坊是默认，外部 agent 是可选

- 墨坊是内置 agent：甄别、联网验证、取正文、内容梳理默认全部由它处理，在列表里固定第一行，不能删除或停用。
- 不接入外部 agent 时，墨渠的行为和现在完全一样。
- 只有用户接入一个外部 agent，**并且**亲手把某一步指定给它，那一步才换人。

| 方式 | 谁发起 | 靠什么 | 今天能接谁 |
|---|---|---|---|
| ① 按家族规范提供 MCP 服务 | 墨渠调用 agent | 家族规定的两个标准工具 | 现在没有一家实现；留给将来 |
| ② 一次性问答（命令行） | 墨渠启动命令，问一句、答完退出 | 蓝图的 headless 派发 | Qoder 命令行、DSH |
| ③ 领活 | agent 来领任务、交结果 | 家族 MCP 网关 + 墨渠自己的工具 | 四家都能接，要人去 agent 那边发起 |
| ④ 经墨枢派发 | 墨枢送达，agent 再用③交回 | 墨枢派发 + ③ | 现在只有 WorkBuddy 有派发通道 |

### 出错时由用户决定

- 外部 agent 没响应或出错：任务如实失败，写明是哪个 agent、什么原因。不自动重试，不自动换。
- 失败卡上给两个选择：「重新调用它」；「换一个 agent 重试」（列出墨坊和其它已接入、能做这一步的 agent）。只对这一次重试生效，不改默认设置。
- 停在决策门时，「重新甄别」旁同样可以选用哪个 agent 重判。
- 一期覆盖甄别这一步（最常见）。取正文交给外部 agent 失败时，提示里指引把「取正文」改回墨坊后重新接入。

### 数据形状（接手时按这个实现）

```ts
type AgentMethod = 'mcp' | 'command' | 'pull' | 'hub';
type AgentStep = 'analyze' | 'verify' | 'source';
interface AgentProfile {
  id: string;                 // 小写字母、数字、连字符
  name: string;               // 给用户看的名字
  method: AgentMethod;
  enabled: boolean;
  steps: AgentStep[];         // 能做哪些步骤
  config:                     // 随方式不同
    | { command: string; args: string[] }                                                  // mcp
    | { command: string; args: string[]; promptVia: 'stdin' | 'arg'; output: 'text' | 'json'; outputField?: string; timeoutMs?: number }  // command
    | Record<string, never>                                                                   // pull
    | { software: string; project: string };                                                 // hub
  lastTest: { time: string; ok: boolean; message: string } | null;
}
interface AgentRoutes { analyze: string; verify: string; source: string }   // 'mofang' 或 agent 的 id
interface AgentRunInput { step: AgentStep; skill: { id: string; version: string }; messages: FamilyChatMessage[]; temperature?: number }
interface AgentRunResult { content: string; model?: string }
```

- `agents` 表：`id` 主键、`name`、`method`、`config`（JSON 文本）、`enabled`、`steps`（JSON 文本）、`last_test`（JSON 文本，可空）、`created_at`、`updated_at`。旧表 `agent_mcp_servers` 的行迁成方式①，旧表保留不删。
- `settings.json` 增加 `agentRoutes`，默认 `{ analyze: 'mofang', verify: 'mofang', source: 'mofang' }`。

### 家族规范（五部分）

1. **传输**：MCP stdio，换行分隔的 JSON-RPC 2.0，协议版本 `2025-06-18`；须实现 `initialize`、`tools/list`、`tools/call`；日志只走 stderr。
2. **产品工具**（家族给 agent 用）：工具名 `<产品>.<工具>`；产品在能力登记里声明 MCP 入口；MCP 进程不直接开产品数据库，走产品 HTTP。
3. **agent 服务**（agent 适配家族）：须提供两个工具。
   - `mofamily_agent_info`：无入参，返回 `{ name, version, steps: ('analyze'|'verify'|'source'|'refine'|'chunk')[], models?: string[], notes?: string }`。
   - `mofamily_agent_run`：入参 `{ request: { step, skill: { id, version }, messages, temperature? }, timeout_ms? }`，返回 `{ content, model? }`。与墨坊的调用约定（消息进、回答出）同形。
4. **一次性问答**：命令模板；问题怎么送（标准输入或参数）；回答怎么读（整段输出，或 JSON 取某个字段）；非 0 退出码即失败。
5. **领活**：agent 用 `mochannel.agent_tasks / agent_claim / agent_submit / agent_abandon`。

## 五、分期任务

### 一期：规范落地 + 方式①② + 路由 + 设置页 + 出错选择

**1. 真实联调**（脚本放 `mochannel/.tmp-verify/agent-probe/`）

- [ ] 读全 `qodercli --help` 与 `dsh headless --help`。
- [ ] 在空的临时目录里各发一句「只回复 OK」，记录：问题走标准输入还是参数、回答在标准输出里的形态、耗时、有没有写会话文件。
- [ ] 长问题（约 3 万字）走标准输入、走参数各试一次。
- [ ] 试能否指定系统提示词、能否禁用工具。
- [ ] 据此写内置预设；没验证到的项在界面上标「未实测」。把实际运行次数写进第八节。

**2. 家族规范**

- [ ] 新增 `docs/family/design/墨家族MCP接入规范.md`（上面五部分，并把墨忆、墨库、网关的现有做法如实记进去）。
- [ ] 更新 `docs/README.md` 索引、`docs/_sidebar.md`；蓝图第六节加第 5 条。
- [ ] 内核新增 `mokernel/src/agent/mcp-spec.ts`（常量、类型、两个工具的名称与入参结构），`src/index.ts` 加导出；跑内核的类型检查、测试、构建。

**3. 墨渠数据层**

- [ ] `src/core/store.ts`：`agents` 表、迁移、增删改查。
- [ ] `src/main/index.ts`：`settings.json` 增加 `agentRoutes`（读入时缺省或非法回落墨坊）。

**4. 墨渠核心层**（新目录 `src/core/agents/`）

- [ ] `types.ts`：上面的数据形状。
- [ ] `mcp.ts`：由 `agent-mcp.ts` 升级。启动后先列工具，确认有 `mofamily_agent_run`，没有就报出对方实际有哪些工具；补上中止、单次超时（默认与墨坊调用一致）、输出上限、结束整棵进程树。
- [ ] `command.ts`：一次性问答。给 `runProcess` 加一个可选的标准输入；按 `promptVia` / `output` / `outputField` 组装与解析。
- [ ] `router.ts`：按步骤找到该用的 agent，没指定就是墨坊；支持「仅这一轮」的临时指定。
- [ ] `src/core/skills/runner.ts`：`runSkillStep` 增加「用哪个 agent」的选项并按方式分发；调用记录写明 agent 与方式（路径写成 `mcp:<id>`、`command:<id>`）。去掉 `agentMcpServer` 这个半成品选项。
- [ ] `src/core/call-log.ts`、`src/core/store.ts`：调用目标放宽到可以是 agent 的 id（两处类型副本都要改），界面显示 agent 的名字。
- [ ] `src/core/llm.ts`、`src/core/verify.ts`、`src/core/skills/source-agent.ts`、`src/core/pipeline.ts`：三处调用传入该用的 agent；联网验证前的在线检查看这一步该用的 agent；状态文案「交给墨坊甄别中…」在换人时写那个 agent 的名字。
- [ ] `src/core/failure.ts`：失败翻译按 agent 名字组句（墨坊的三种规则保留）。
- [ ] `src/core/pipeline.ts`：`reanalyze` 接受「这一次用哪个 agent」。
- [ ] 内容梳理仍只走墨坊。

**5. 主进程与 preload**

- [ ] `src/main/index.ts`：通道改为「列出、保存、删除、测试」，加上「重新甄别时指定 agent」；去掉 `agent-mcp-tools`、`agent-mcp-call`（没人用，又会启动任意命令）。
- [ ] 「测试」：方式①启动并确认有标准工具、读出能做的步骤；方式②发一句固定的小问题。
- [ ] 快照带上 agent 清单。
- [ ] `src/preload/api.ts`：动作同步改；`tests/boundary.test.ts` 白名单同步。

**6. 界面**

- [ ] `SettingsModal.vue`：「外部 Agent MCP」改成「外部 Agent」，去掉「还没接通」。
- [ ] `App.vue`：失败卡上加「重新调用它」「换一个 agent 重试」；决策门的「重新甄别」旁可选用哪个 agent。

```
外部 Agent
甄别、联网验证、取正文默认都由墨坊处理。需要时可以接入外部 agent，再把某一步指定给它。

已接入的 agent                                    [＋ 接入外部 agent]
  ● 墨坊（内置）   甄别 · 验证 · 取正文 · 梳理        ● 在线
  （还没有外部 agent）

各步骤用哪个 agent（默认都是墨坊）
  甄别 [墨坊（内置）▾]   联网验证 [墨坊（内置）▾]   取正文 [墨坊（内置）▾]
  内容梳理：墨坊（暂只支持墨坊）

点「接入外部 agent」先选方式（四选一，每种一句说明），再填对应的表单，底部「测试」「保存」。
```

```
任务失败：Qoder 命令行在限定时间内没有返回（与来源网站无关）。
  [重新调用 Qoder 命令行]   [换一个 agent 重试 ▾：墨坊 / DSH]
```

**7. 测试与自检**

- [ ] 单测：用 Node 子进程做的「按家族规范的假 MCP 服务」；假的「一次性问答」命令（读标准输入、打印回答、模拟超时与非 0 退出）；默认仍是墨坊；路由选择；出错不自动重试也不自动换；临时指定只管一轮；失败如实留痕。
- [ ] 更新 `tests/agent-docking.test.ts`（墨坊的失败文案与在线判断仍然要成立）。
- [ ] `scripts/ui-harness/preload.cjs` 与 `scripts/verify-ui.mjs`：覆盖新的设置页流程和失败卡的两个选择。

**8. 收尾**

- [ ] 文档：开发日志、审查台账、需求文档、设计文档、《技能化与Agent设计》第十五节、墨渠 README。
- [ ] 一期自审（见第六节）。

### 二期：方式③领活

- [ ] 墨渠登记 MCP 入口；新增 `src/mcp/server.ts`（不引新依赖，手写 JSON-RPC，和网关的壳同一写法）。工具：`ingest`、`agent_tasks`、`agent_claim`、`agent_submit`、`agent_abandon`、`task_get`。决策仍然只能由用户在墨渠里做。
- [ ] `src/core/http-api.ts`：`GET /channel/agent-tasks`（列待领取的）、`POST /channel/agent-tasks`（领取，带租期）、`POST /channel/agent-submit`、`POST /channel/agent-abandon`。把 `/channel/tasks/:id` 一并补进内核声明。
- [ ] 内核 `FAMILY_API.mochannel` 加路径与类型化客户端（只增不改），重新构建内核。
- [ ] `src/core/agents/pull.ts`：登记「待领取」请求，等 agent 交回结果再继续；点停止即撤销；租期过了可被重新领。
- [ ] `src/core/pipeline.ts`：等待期间让出队列位（沿用决策门的放行机制），不堵住后面的任务。
- [ ] 设置页方式③的表单：显示名、能做的步骤；给出一句可以直接发给 agent 的话。
- [ ] 测试：用真实回环 HTTP 测领取、租期、撤销、让出队列；跨项目冒烟——用网关的客户端连墨渠的 MCP 服务，确认工具能列出、能调用。
- [ ] 文档与二期自审。

### 三期：方式④经墨枢派发

- [ ] `src/core/agents/hub.ts`：领活 + 调墨枢 `POST /api/dispatch` 把一句指引送达 agent。
- [ ] 墨枢没运行、或该软件没有派发通道时如实说明。
- [ ] 设置页方式④的表单：显示名、墨枢里的软件、项目目录。
- [ ] 测试：用假墨枢测派发成功、墨枢离线、无派发通道。
- [ ] 文档与三期自审；最终汇报并请用户测试。

## 六、验证与自审

**每期必跑**：

- 墨渠四道门禁：`npm run typecheck`、`npm test`、`npm run build`、`npm run verify:ui`。只增不减：单测不少于 113 条，界面自检不少于 557 项。
- 内核（仅改了内核时）：`npm run typecheck`、`npm test`、`npm run build`。
- 网关：`npm test`。
- 界面改了就逐张看 `.tmp-verify/ui-shots/` 里的相关截图。

**每期自审**（做完再做下一期）：

1. 对照第五节逐项核对，确认每一项都真的做了。
2. 重读本期的全部改动，查三件事：文案是否如实（没做到的不写成做到了）、留痕是否完整（调用记录、流水）、默认是否仍是墨坊。
3. 查有没有带进新的依赖、有没有改到内核既有内容、有没有把测试写松。
4. 跑一遍全部门禁，把结果写进开发日志和第八节。

## 七、不在范围 / 已知限制

- 不新增依赖，不提交代码。内核只有两处只增不改的改动。
- WorkBuddy、Trae 在本机 PATH 里没有命令行，现阶段只能走方式③④。
- 网关在启动时扫描一次注册表：要先开墨渠，再在 agent 里启动网关。这是网关现有行为。
- 墨渠的 MCP 入口和墨忆、墨库一样指向源码脚本，安装包形态另行处理。
- 梳理步骤交给外部 agent（需要另写一份梳理技能）、搜索失败与无结果分开留痕，都不在这次范围。

## 八、进度（接手从这里继续）

| 期 | 任务 | 状态 | 完成时间 | 备注 |
|---|---|---|---|---|
| 准备 | 方案文档落盘 | 已完成 | 2026-12-20 12:32:49 | 本文件 |
| 一期 | 1. 真实联调 | 已完成（有保留） | 2026-12-20 12:50:01 | 12 次运行全部停在账号这一步：Qoder 命令行没有登录；DSH 的日日新只配在网页模式里，一次性问答模式读不到。调用方式（标准输入、参数、长问题）已验证；成功时的回答样子没有验证。记录见 `mochannel/.tmp-verify/agent-probe/联调记录.md` |
| 一期 | 2. 家族规范（文档 + 内核约定） | 已完成 | 2026-12-20 12:58:10 | 新增《墨家族MCP接入规范》；内核新增 `src/agent/mcp-spec.ts` 和导出、测试 7 条。内核类型检查 0 错误、测试 80 条里 79 条通过 0 条失败、构建通过 |
| 一期 | 3. 墨渠数据层 | 未开始 | | |
| 一期 | 4. 墨渠核心层 | 未开始 | | |
| 一期 | 5. 主进程与 preload | 未开始 | | |
| 一期 | 6. 界面 | 未开始 | | |
| 一期 | 7. 测试与自检 | 未开始 | | |
| 一期 | 8. 文档与自审 | 未开始 | | |
| 二期 | 方式③领活 | 未开始 | | |
| 三期 | 方式④经墨枢派发 | 未开始 | | |
| 收尾 | 最终汇报、请用户测试 | 未开始 | | |

**真实联调的实际运行次数**：12 次（2026-12-20 12:35–12:50，其中前一位接手的 agent 运行 5 次，本轮 7 次），全部停在「没有可用的账号」，没有一次拿到模型回答。

**接手时的备忘**（做的过程中把拿不准的事记在这里）：

- 2026-12-20 12:50:01　方案第一节第 6 条的前提与实际不符：Qoder 命令行没有登录（需要用户运行 `qodercli login`）；DSH 的日日新配置在网页模式里，一次性问答模式用的是 deepseek 官方通道、没有密钥。把日日新的配置（含密钥）复制到一次性问答模式才能用，涉及搬运密钥，没有做。需要用户决定：登录 Qoder 命令行；DSH 是由用户自己在一次性问答模式里配好账号，还是同意复制那条配置。
- 2026-12-20 12:58:10　DSH 一次性问答没有「指定系统提示词」「禁用工具」「不保存会话」的选项，每次运行都会在 `~/.dsh/sessions` 留一份会话记录。内置预设按实际情况写，技能说明只能和问题一起作为任务内容送入。
- 2026-12-20 12:58:10　`docs/family/design/README.md`（目录索引）里原有的标题和表头是乱码（编码被写坏过），本次只在末尾加了一行，没有改动原有内容。

## 九、接手检查单

- [ ] 读过第一到第四节。
- [ ] 跑过四道门禁，结果与第三节基线一致（或不低于）。
- [ ] 看过要改的文件的改动时间，确认没有别人正在改。
- [ ] 从第八节第一个没勾的任务开始。
