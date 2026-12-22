# 墨家族 MCP 接入规范

> 版本 v1.0 · 2026-12-20 12:52:00 · 状态：已定案（用户 2026-12-20：接口由墨家族来定义）
> 用途：外部 agent 接入墨家族时照这份做。代码里的约定在 `mokernel/src/agent/mcp-spec.ts`（常量、类型、校验函数），改这份文档时同步改那里。
> 由来：《墨渠 外部Agent接入方案》一期产出；依据是《墨家族生态扩展蓝图》第六节、第八节第 5 条。

## 〇、一句话说明

墨家族的产品和外部 agent 之间只说一种话：**MCP**（换行分隔的 JSON-RPC 2.0，走标准输入输出）。

- **产品把能力交给 agent 用**（第 2 部分）：产品提供 MCP 服务，工具名是 `<产品>.<工具>`。
- **agent 替产品干活**（第 3 部分）：agent 提供 MCP 服务，带两个标准工具 `mofamily_agent_info` 和 `mofamily_agent_run`。
- agent 做不到提供 MCP 服务时，还有两种办法：一次性问答（第 4 部分）和领活（第 5 部分）。

## 1. 传输

- MCP over stdio：标准输入、标准输出里一行一条 JSON-RPC 2.0 消息，换行符 `\n`。
- 协议版本 `2025-06-18`（常量 `MOFAMILY_MCP_PROTOCOL_VERSION`）。
- 必须实现三个方法：`initialize`、`tools/list`、`tools/call`；`ping` 可选。
- 日志和诊断信息只写标准错误，标准输出里只能有协议消息（混进别的内容会让对方解析失败）。
- 进程启动后不需要额外参数；需要的位置信息（数据目录等）通过环境变量传入。

## 2. 产品工具（家族给 agent 用）

- **工具名**：`<产品>.<工具>`，例如 `momemo.memory_search`、`mochannel.agent_tasks`。产品自己写工具时只用后半部分的名字，前面的 `<产品>.` 由网关在转发时加上。
- **声明入口**：产品在能力登记里写上 `mcp: { command, args }`。现在家族里的写法是命令用 `node`，参数是 `['--experimental-strip-types', <产品 src/mcp/server.ts 的绝对路径>]`。
- **数据来源**：MCP 进程不直接打开产品的数据库。产品在运行时走它自己的 HTTP 接口（查注册表拿到端口，再带令牌访问）；产品没在运行时，可以读本地只读快照，但不能抢数据库的锁。

现状（2026-12-20 按源码核对）：

| 产品 | 协议实现 | 入口 | 工具 | 数据来源 |
| --- | --- | --- | --- | --- |
| 墨忆 | 官方 SDK `@modelcontextprotocol/sdk` | `momemo/src/mcp/server.ts` | `memory_search`、`memory_stats` | 在线走 HTTP；离线读只读快照（只做关键词检索） |
| 墨库 | 官方 SDK `@modelcontextprotocol/sdk` | `mokb/src/mcp/server.ts` | `kb_search`、`kb_graph`、`kb_timeline`、`kb_stats` 等 | 在线走 HTTP；离线读只读快照 |
| 家族 MCP 网关 | 手写 JSON-RPC（不引 SDK） | `mofamily-mcp/src/gateway.ts`（外壳）、`runtime.ts`（核心） | 各产品的工具（已改名）加一个 `mofamily_status` | 注册表 |

### 家族 MCP 网关现在怎么做

外部 agent 只需要配置一条 stdio 命令指向网关，网关负责其余的事：

1. 启动时读一次注册表，找出在线并且声明了 MCP 入口的产品。**之后不刷新**——所以要先开产品，再在 agent 里启动网关。
2. 逐个启动这些产品的 MCP 服务，列出工具，把工具名改成 `<产品>.<工具>`，说明文字前面加上 `[<产品>]`。
3. 把所有工具连同 `mofamily_status` 一起提供给 agent；调用时按名字找到对应的产品转发。
4. 命令写的是 `node` 时，网关会换成本机可用的 Node（先看环境变量 `MOFAMILY_MCP_NODE` 或 `MOFORGE_MCP_NODE`，再找 nvm 下版本最高的一个）。
5. 网关自己的客户端只实现 `initialize`、`tools/list`、`tools/call`，单次请求默认 10 秒超时。

墨枢里内嵌的是同一份核心（`/api/mcp/tools`、`/api/mcp/call`、`/api/mcp/status`）。

## 3. agent 服务（agent 适配家族）

agent 按第 1 部分提供 MCP 服务，并且必须带下面两个工具。名字、入参、返回都是固定的。

### `mofamily_agent_info`

没有入参。返回这份 JSON：

```json
{ "name": "显示名字", "version": "版本", "steps": ["analyze", "verify"], "models": ["可选：模型名"], "notes": "可选：说明" }
```

- `name` 不能为空；`steps` 至少有一项，只认下面五种：

| 步骤 | 含义 |
| --- | --- |
| `analyze` | 甄别 |
| `verify` | 联网验证 |
| `source` | 取正文 |
| `refine` | 内容梳理 |
| `chunk` | 分片 |

### `mofamily_agent_run`

入参：

```json
{
  "request": {
    "step": "analyze",
    "skill": { "id": "mochannel.screen", "version": "1.0.0" },
    "messages": [{ "role": "system", "content": "技能说明" }, { "role": "user", "content": "要处理的内容" }],
    "temperature": 0.2
  },
  "timeout_ms": 30000
}
```

- `messages` 与家族调用墨坊的约定同形：每条消息有 `role`（`system`、`user`、`assistant` 之一）和字符串 `content`；至少一条。
- `temperature`、`timeout_ms` 可省略。

返回：

```json
{ "content": "回答", "model": "可选：实际使用的模型" }
```

- `content` 是回答正文，不能为空。回答里要求是 JSON 的，由调用方（产品）按技能约定去解析。
- 干不了或出错时，按 MCP 的做法返回 `isError: true`，并在内容里写明原因；不要返回一段空回答冒充成功。

### 校验函数（`mokernel/src/agent/mcp-spec.ts`）

| 函数 | 用途 |
| --- | --- |
| `mofamilyToolName(产品, 工具)` / `splitMofamilyToolName(名字)` | 拼出、拆开 `<产品>.<工具>` |
| `isMofamilyAgentStep(值)` | 判断是不是五种步骤之一 |
| `parseMofamilyAgentInfo(值)` | 读出 `mofamily_agent_info` 的返回；不合格返回 `null` |
| `parseMofamilyAgentRunResult(值)` | 读出 `mofamily_agent_run` 的返回；内容为空或结构不对返回 `null` |
| `isMofamilyAgentRunInput(值)` | agent 服务端检查收到的请求是否合规 |

## 4. 一次性问答（命令行）

agent 做不到提供 MCP 服务、但有「问一句、答完退出」的命令行时用这种办法。

| 项目 | 要说明的内容 |
| --- | --- |
| 命令模板 | 要启动的程序和固定的参数，问题所在的位置用占位符标出 |
| 问题怎么送 | 通过标准输入，或者替换进某个参数 |
| 回答怎么读 | 整段标准输出，或者输出是 JSON 时取其中某个字段 |
| 失败 | 退出码不是 0 就是失败，原因通常在标准错误里 |
| 限制 | 单次等待时间的上限 |

本机实测（2026-12-20，完整记录见 `mochannel/.tmp-verify/agent-probe/联调记录.md`）：

| 项目 | Qoder 命令行 1.1.113 | DSH 0.3.0-rc.3 |
| --- | --- | --- |
| 问一句就退出 | `qodercli -p` | `dsh headless "任务"` |
| 问题走标准输入 | 没有说明 | 任务写 `-` |
| 问题走参数 | `[query...]` | `[task...]` |
| 指定系统提示词 | `--system-prompt` | 没有这个选项 |
| 禁用工具 | `--tools ""` | 没有这个选项 |
| 不保存会话 | `--no-session-persistence` | 没有这个选项；每次运行都会留一份会话记录 |

两个命令行的标准输入和参数两种送法都已实测能到达程序；今天因为账号未登录、密钥不在这一次性问答模式里，没有拿到过模型回答，成功时的回答样子和耗时还没有验证。

## 5. 领活

agent 通过家族 MCP 网关使用产品提供的工具，自己来领任务、交结果：

- `mochannel.agent_tasks`：列出等待领取的任务。
- `mochannel.agent_claim`：领取一个任务（带租期，过了租期可以被重新领）。
- `mochannel.agent_submit`：交回结果。
- `mochannel.agent_abandon`：放弃任务。

需要人决定的事（例如墨渠的决策门）不通过领活交给 agent。

**状态：这一部分是约定，还没有实现。** 墨渠在《外部Agent接入方案》二期落地这些工具；在那之前，网关里列不出它们。

## 6. 安全约定

- 只在本机通信；令牌由产品保管，MCP 进程通过环境变量或注册表取得，不写进日志。
- 产品启动 agent 的 MCP 服务时不经过 shell；agent 的启动命令由用户在产品界面里填写。
- 外部 agent 出错时，产品如实告诉用户是哪个 agent、什么原因，由用户决定下一步；不自动重试，也不自动换别的 agent。

## 7. 变更记录

- 2026-12-20 12:52:00　v1.0　首次成文。按源码核对了墨忆、墨库、网关的现有做法；第 5 部分的领活工具是约定，尚未实现。
