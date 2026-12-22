# 客户端 BYOK 配置管理收权的失效模式与接入形态应对

> **版本** v1.0　**创建时间** 2026-12-05
> 适用范围：墨家族所有需要「把模型写入第三方客户端配置」的产品(墨桥已实锤，墨坊/后续产品接入第三方客户端前必读)
> 触发事件：Qoder 2026-11 月更新后 BYOK 管理迁移至 agent daemon 体系，墨桥直写 settings.json 的条目被架空(详见墨桥踩坑手册 S-28 同期条目)

---

## 1. 失效模式：客户端 BYOK 管理收权的三个信号

第三方 IDE/客户端正在系统性把「自定义模型(BYOK)」的配置管理**收权**——从"用户可编辑的配置文件"迁移到"客户端自管理的 daemon/云端体系"。墨桥(以及任何同类工具)直写配置文件的模式会随之失效。三个可识别的信号：

### 信号 1:配置文件从「输入」变成「输出」

- **旧版**：配置文件是权威数据源，客户端启动/刷新时读取 → 外部改文件 + 重启客户端 = 生效
- **新版**：客户端自持权威状态(daemon 内存态 / 加密 catalog / 云端账号)，配置文件变成客户端**生成写出的报表**——外部修改后，客户端不重读，且下次客户端写盘时会用自己真源的状态**覆盖**外部修改
- **识别特征**：配置文件顶层出现客户端自管理的新键(如 Qoder 新增 `enabledPlugins`、`mcpServers`);外部写入的条目在客户端重启后被静默清除/部分清除

### 信号 2:BYOK 配置走 daemon RPC 而非文件

- **识别特征**(逆向 asar 可见)：客户端主进程不再直接读写配置文件，而是向 agent daemon 发 `update_byok_config` / `list_byok_configs` / `create_byok_config` 等 RPC 命令；daemon 有版本握手(Wire protocol)、能力声明(capability)、配置迁移事件(CONFIG_MIGRATION_RESULT)
- **Qoder 实锤**:`qodercn-agent-sdk` 启动 qodercli 进程(Wire 协议 stdio),BYOK 命令全集:`create_byok_config / update_byok_config / delete_byok_config / check_byok_config(连通性校验) / validate_byok_model(单模型校验) / list_byok_configs / get_byok_config / set_model_preferences`

### 信号 3:模型目录/凭据加密或云端化

- **识别特征**：模型 catalog 缓存从明文 JSON 变成加密/二进制(如 Qoder 的 `catalog-v7` 以非 JSON 头开始)；API Key 在客户端自有存储中被加密(Trae 的 ak 字段 AES-GCM)
- **含义**：外部工具无法读写客户端的模型登记与凭据，直写路径彻底关闭

## 2. 两个实锤案例

| 案例 | 失效机制 | 现象 | 墨桥现状 |
| --- | --- | --- | --- |
| **Qoder**(2026-11 更新) | BYOK 迁移 agent daemon + settings.json 变输出物 + catalog 加密 | 直写的 providers 条目被 daemon 生成的 settings.json 覆盖丢弃(OC/AC 键消失)；写入的模型 model 字段即使用户在 Qoder UI 可见，调用走 daemon 的 byok 配置，与文件不同步 → 报错 | 写入失效，适配中(daemon RPC 协议已逆向：create/update/delete/check_byok_config 形状已提取) |
| **Trae**(2026-11-18 起) | 启动时用云端数据重建模型清单(直写 state.vscdb 被清)+ API Key 自有 AES-GCM 加密 | 直写 state.vscdb 的条目被云端重建清掉；明文 Key 无法被 Trae 解密鉴权 | 已降级为**引导式接入**(墨桥提供参数，用户在 Trae UI 手动添加) |

## 3. 接入形态分级(应对决策树)

墨桥把写入目标分为三级形态，**每个目标显式声明自己的形态**，不再靠隐性假设：

```
客户端 BYOK 配置管理机制
│
├─ 配置文件 = 权威输入,客户端会重读
│   → 形态【auto-write】自动写入(WorkBuddy/DSH/墨坊——家族内产品与稳定格式)
│      写入器带：备份/校验/回滚/写入后幂等复核(复核失败立即告警"客户端可能收权")
│
├─ 客户端提供 daemon/CLI 配置协议(逆向可行,或官方 CLI 支持)
│   → 形态【daemon-adapter】协议适配(AtomCode daemon 模式;Qoder daemon 适配中)
│      墨桥管理协议连接,per-client adapter 实现;协议随客户端版本变化需跟进
│
└─ 云端重建/加密/无外部写入路径
    → 形态【guided】引导式(Trae 模式;Qoder 适配完成前临时降级为此)
       墨桥只提供「一键复制参数」+ 分步引导,用户在客户端 UI 手动添加
       (用户在 UI 里添加的条目是客户端一等公民,由客户端自身机制保证存续)
```

**补充形态:forward-only(转发口)**——墨桥转发口(127.0.0.1:31280)对所有客户端暴露统一的 OpenAI 兼容入口。客户端里手动添加**一个**「墨桥」provider 即可消费全部墨桥模型。它是 guided 形态的增强：手动配置从「每线一个条目」减为「一个墨桥条目」，且条目形状极简(不随墨桥内部接入线变化)。注意：模型列表在客户端侧是否自动跟随，取决于客户端是否支持 BYOK 模型动态拉取(Qoder 的 BYOK models 目前是添加时静态登记，未证实动态拉取)。

## 4. 决策要点(接入第三方客户端前的检查清单)

1. **先确认客户端的 BYOK 配置源**：配置文件是输入还是输出？(改一个 displayName 后看客户端是否重读——输出物特征的直接验证)
2. **找官方 CLI/SDK**:客户端自带 CLI/daemon 的，优先对接官方协议(受支持面广、随版本有文档)；无官方协议再考虑逆向 asar(成本高、随版本失效)
3. **更新前跑 provider-validation 的客户端**(如新版 Qoder 的 `checkCustomInput`):配置写入会被真实连通性校验拦截——校验不过的参数(错误的 Key/地址)根本写不进去，这类客户端**必须先保证链路通再谈写入**
4. **写入后必须复核**：写入成功 ≠ 条目存活。客户端回写/云端重建都可能在数秒~数分钟内清除外部条目，写入器必须做幂等复核并告警
5. **降级预案常备**：任何 auto-write 目标都要有 guided 降级路径(参数一键复制 + 引导文案)，客户端收权时产品体验不断崖

## 5. 墨坊的适用性

- 墨坊(mofang)作为**家族内产品**，配置机制(config.json providers + kernel owner 命名空间)由家族定义——属于「输入型配置文件」，**本文失效模式不适用于家族内部互写**
- 适用场景一：墨坊若未来**接入外部客户端**(像墨桥一样把模型写入第三方 IDE)——接入前按 §4 清单检查目标客户端的 BYOK 管理机制，选对形态
- 适用场景二：墨坊自身若向 **IDE 化/BYOK 化演进**(允许用户在墨坊里添加自己的第三方模型 Key)——参考 Qoder 教训：**BYOK 真源从一开始就放 daemon/服务层统一管理**(RPC 读写)，不要走「用户可编辑的配置文件」路线，避免未来收权重构；同时保留配置文件的导出兼容(本文 §1 的教训反向应用)

---

## 附：Qoder daemon 协议速查(逆向自 app.asar,2026-11-30,Qoder CN 版本以当时为准)

```
传输:主进程 → qodercli 子进程(qodercn-agent-sdk 启动,Wire protocol stdio,有版本握手与 capability 声明)
命令(经 connection.query(method, params)):
  create_byok_config { config }          → { config }      新增 BYOK
  update_byok_config { config }          → 更新(config 形状:{ providerId, baseUrl, displayName,
                                                             protocol: 'openai'|'anthropic',
                                                             authType: 'bearer'(anthropic 为 api-key),
                                                             model: defaultModelId,
                                                             models: [{ model, displayName, contextWindow,
                                                                        maxOutputTokens, isVision, isReasoning, efforts }],
                                                             apiKey?(按条件携带,更新时校验 BYOK_CONNECTION_AUTH_REQUIRED) })
  delete_byok_config { target }          → 删除
  check_byok_config { config }           → { success, error, code, requestId, details }  连通性校验
  validate_byok_model { provider, model, api_key, url?, style?, model_type?, provider_type? } → { success }
  list_byok_configs                      → { configs }
  get_byok_config                        → { providers }
  set_model_preferences { config }       → maxTokens 偏好
注意:updateByokConfig 更新前会跑 provider-validation(checkCustomInput 真实请求校验),校验不过 → validation-failed 拒绝保存。
```
