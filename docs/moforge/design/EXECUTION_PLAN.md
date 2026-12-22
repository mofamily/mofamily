# 最小实现路径 · 任务边界 · 验收清单 · 执行顺序（执行基线）

> 步骤 6 产出 | 依据：`BUSINESS.md §1.4`（8 条验收判据）、`SCOPE.md`（档位二）、`PLAN_SUMMARY.md`（缺失项默认兜底）
> 约束：**全程不插入人工确认**。所有待拍板项均已在 §4 预置默认值；执行中遇到分支直接按默认走，分歧记入文档不留问题。

---

## 一、最小可验收路径（推导逻辑）

**验收的充分必要条件 = BUSINESS §1.4 的 8 条判据**。任何不服务于这 8 条的功能都不在最小路径内。

```
判据1 构建成功 ──→ M0 构建环境闭环（JAVA_HOME 注入 + UTF-8）
判据2 启动成功 ──→ M1 可运行骨架（H2 + 多 Profile）
判据3 Swagger ──→ M3 契约层（SpringDoc）
判据4 登录链路 ──→ M2 认证鉴权（JWT+RBAC）
判据5 401/403/400 ─→ M2 + M4（异常映射）
判据6 CRUD+数据权限 → M5 业务模板模块（biz 示例）
判据7 测试全绿 ──→ M6 测试收口
判据8 Docker ───→ M7 交付物（Dockerfile 只写不实测，daemon 未运行）
─────────────────────────────────────────
以上 = 里程碑 A（骨架，对应步骤 7–22 左右）
─────────────────────────────────────────
里程碑 B：体检业务五域（预约→流程→报告→档案→随访）
里程碑 C：AI 模块（AiClient 接口 + Mock，异步任务）
里程碑 D：终验（全链路回归 + 文档收口）
```

**裁剪原则**：骨架 8 条判据达成即具备验收资格；业务域按「先正向主流程、后异常边界、最后统计/提醒」顺序压缩，Could 级功能（审计日志、登录锁定、全文索引、文件上传）全部移出最小路径，进 `BACKLOG.md`。

---

## 二、任务边界（固化）

### 2.1 In Scope（最小路径内）

| 层 | 内容 | 对应判据 |
|---|---|---|
| 构建 | `pom.xml`（JDK21、UTF-8 三处）、`build.bat`（注入 `JAVA_HOME=C:\Program Files\Java\jdk-21`）、`.editorconfig`、`.gitignore` | 判据1 |
| 骨架 | 启动类、`application-{,dev,local,prod}.yml`、H2 dev 库、Actuator health | 判据2 |
| 契约 | `Result<T>`、错误码枚举、分页封装、全局异常、参数校验、CORS、TraceId MDC | 判据3/5 |
| 安全 | 注册/登录/刷新/登出、双 Token、BCrypt、Caffeine 黑名单、五级角色、`@PreAuthorize` + `createdBy` 数据权限 | 判据4/5 |
| 数据 | MyBatis-Plus（boot3 starter）、分页插件、逻辑删除、自动填充、乐观锁、18 张表 + 种子数据 | 判据6 |
| 业务 | 预约（防超卖）→ 体检流程 → 报告 → 档案趋势 → 随访提醒，每域：实体/DTO/Mapper/Service/Controller/集成测试 | 判据6 |
| AI | `AiClient` 接口、Mock 实现、异步解读任务（`@Async`）、失败降级文案、对话问答 | 判据6 |
| 质量 | JUnit5 + Mockito 单测、MockMvc 集成测试（H2 `MODE=MySQL`）、并发超卖测试 | 判据7 |
| 交付 | `run.bat`、README、Dockerfile（标注未实测）、`doc/sql/` 脚本 | 判据2/8 |

### 2.2 Out of Scope（移出最小路径 → `BACKLOG.md`）

- 前端工程（Vue3）、文件上传、MySQL 全文索引、审计日志、登录失败锁定、限流、幂等注解化
- Redis / MQ / ES / MinIO（本机不可用）
- Docker 镜像实测、Testcontainers（daemon 未运行，只写文件）
- OAuth2 / 短信邮件 / 真实支付
- 微服务拆分、多数据源、分库分表

### 2.3 质量门（每阶段出口条件，不满足不进下一阶段）

1. `mvn -q compile` 零错误、零新增警告级别错误
2. 该阶段新增代码有对应测试且全绿
3. 无明文密码/密钥进源码或日志
4. 中文注释、接口响应、日志无乱码

---

## 三、验收清单（可机器验证，逐项对应判据）

| # | 检查项 | 验证方式 |
|---|---|---|
| AC-01 | `build.bat` 输出 `BUILD SUCCESS` | 执行脚本 |
| AC-02 | 启动后 `GET /actuator/health` 返回 `{"status":"UP"}` | curl |
| AC-03 | `POST /api/v1/auth/register` 返回用户且库中密码为 BCrypt 密文 | 测试断言 |
| AC-04 | `POST /api/v1/auth/login` 返回 accessToken+refreshToken；错误密码 401 且提示与用户不存在一致 | 测试断言 |
| AC-05 | 无 Token 访问受保护接口 → 401；篡改 Token → 401；登出后原 Token → 401；角色不足 → 403 | 测试断言 |
| AC-06 | Swagger UI（dev）可打开，`/v3/api-docs` 有内容 | curl |
| AC-07 | 用户管理分页：越界页码返回空列表、`size>100` 截断为 100、响应不含密码字段 | 测试断言 |
| AC-08 | 防自锁：禁用/删除自己 → 400；撤销自己超管 → 400；ADMIN 分配角色 → 403 | 测试断言 |
| AC-09 | biz 模板：USER 改他人数据 → 403；MODERATOR 可改全部；新增自动带 `createdBy` | 测试断言 |
| AC-10 | 预约防超卖：并发 20 抢余量 1 → 成功恰 1 次、其余失败；取消后余量恢复 | 并发测试 |
| AC-11 | 体检流程：录入单项 → 异常自动标记 → 总检 → 报告生成覆盖全部异常项，重复生成幂等 | 测试断言 |
| AC-12 | 档案趋势：两次体检后趋势返回 2 点且日期升序 | 测试断言 |
| AC-13 | 随访：异常报告自动生成任务；到期扫描置为待执行 | 测试断言 |
| AC-14 | AI 解读：提交后状态 PENDING→SUCCESS 且内容非空；Mock 异常 → FAILED+降级文案，接口不 500 | 测试断言 |
| AC-15 | `mvn test` 全绿 | 执行 |
| AC-16 | 端到端链：预约→到检→录入→报告→解读→档案→随访 一条链走通 | 集成测试 |
| AC-17 | 中文全链路：注释、日志、错误消息、接口响应无乱码 | grep + 目视 |

**完成定义：AC-01 ~ AC-17 全部通过。**

---

## 四、预置默认决策（替代人工确认，执行期不再询问）

| 项 | 默认 | 触发条件 |
|---|---|---|
| 数据库 | dev/test 用 H2；`application-local.yml` 留 `${DB_URL}/${DB_USERNAME}/${DB_PASSWORD}` 占位 | 用户未提供 MySQL 凭据 → 始终 H2 验收 |
| AI | `AiClient` 接口 + Mock 实现，`${AI_API_KEY}` 有值才切真实客户端 | 未提供凭据 → Mock |
| JWT | dev 内置开发密钥；prod 从 `${JWT_SECRET}` 读取，缺失启动报错 | 始终 |
| 落地路径 | `workspace/ai-health-checkup/`（沙箱内） | 未另行授权 |
| 角色 | 五级 RBAC 全量实现 | 始终 |
| 端口 | 8080 | 始终 |
| 前端 | 不做 | 始终（Backlog） |
| 依赖版本 | Boot 3.5.x / MP 3.5.5+ boot3 starter / Lombok ≥1.18.30 / MapStruct 1.5.x / SpringDoc 2.x / jjwt 0.12.x | 始终 |

**执行中决策规则**：两可方案选「测试更容易写、依赖更少」的一个；文档与实测冲突以实测为准并回填文档；范围外诉求写入 `BACKLOG.md` 不打断当前步骤。

---

## 五、执行顺序（固化，步骤 7 起依序推进）

| 阶段 | 里程碑 | 内容 | 出口 |
|---|---|---|---|
| 1 | M0 构建闭环 | pom + build.bat + .editorconfig + .gitignore + 目录骨架 | AC-01 |
| 2 | M1 可运行骨架 | 启动类 + 三 Profile + H2 + schema/data.sql + Actuator | AC-02 |
| 3 | M2 契约层 | Result/错误码/异常/校验/分页/TraceId | 判据5 相关测试绿 |
| 4 | M3 安全层 | Security+JWT+双Token+黑名单+五级角色+注册登录刷新登出 | AC-03~05 |
| 5 | M4 文档层 | SpringDoc 配置 + 放行路径 + prod 关闭 | AC-06 |
| 6 | M5 系统管理 | 用户分页/增删改/重置密码/启停用/角色分配 + 防自锁 | AC-07/08 |
| 7 | M6 biz 模板 | SC-08 数据权限 CRUD 模板 | AC-09 |
| 8 | M7 交付物 | run.bat / README / Dockerfile | 判据8（文件齐备） |
| — | **里程碑 A 达成 = 骨架验收通过** | | |
| 9 | M8 全量表 | 18 张表 + 种子数据（角色/超管/机构/3 套餐/7 天排班） | 启动建表成功 |
| 10 | M9 预约域 | 套餐/排班余量/下单防超卖/状态机 | AC-10 |
| 11 | M10 体检流程 | 登记/单项录入/异常标记/总检 | AC-11 |
| 12 | M11 报告域 | 报告生成（幂等） | AC-11 |
| 13 | M12 档案域 | 建档/历史指标/趋势 | AC-12 |
| 14 | M13 随访域 | 任务触发/定时扫描/随访记录 | AC-13 |
| 15 | M14 AI 模块 | AiClient/Mock/异步解读/降级/对话 | AC-14 |
| 16 | M15 终验 | E2E 链路 + 全量回归 + 文档收口 | AC-15~17 |

**里程碑 B/C 顺序不可调换**（业务域存在数据依赖：预约→体检→报告→档案→随访→AI 解读引用报告）。

---

## 六、风险预案（执行期免确认处理）

| 风险 | 自动处理 |
|---|---|
| `mvn` 仍走 JDK 8 报错 | 所有构建一律经 `build.bat`（内含 `set "JAVA_HOME=C:\Program Files\Java\jdk-21"`），不直接敲 `mvn` |
| H2 与 MySQL 语法差异 | schema.sql 以 H2 `MODE=MySQL` 可执行为准编写，避免 MySQL 独有语法（FULLTEXT 等已裁掉） |
| MP 分页静默失效 | 阶段 2 即显式注册 `PaginationInnerInterceptor` 并加测试 |
| Lombok+MapStruct 冲突 | `annotationProcessorPaths` 顺序：Lombok → lombok-mapstruct-binding → MapStruct |
| 端口 8080 被占 | 备用 8081，同步改 README |
| 依赖下载失败 | 重试一次；仍失败则降一个小版本重试并记录 |
