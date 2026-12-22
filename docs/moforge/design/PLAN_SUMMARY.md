# 规划汇总 · 缺失项 · 冲突点 · 自动执行上下文

> 步骤 5 产出 | 生成时间：2026-10-09
> 汇总来源：`CLARIFICATION.md`（需求澄清框架）、`BUSINESS.md`（目标/角色/场景）、`SCOPE.md`（能力范围）+ 上一轮呈报的「AI 体检管理」目录与数据库规划
> 用途：作为后续步骤自动执行的**唯一事实基线**（Single Source of Truth），冲突处以本文档为准

---

## 一、已确认规划（Confirmed）

### 1.1 技术栈与版本（已落定，不再讨论）

| 项 | 决策 | 出处 |
|---|---|---|
| JDK | **JDK 21**（本机 `C:\Program Files\Java\jdk-21`） | D2 默认，SCOPE 实测 |
| 框架 | **Spring Boot 3.5.x** + Spring Security 6 | D2/D7 默认 |
| ORM | **MyBatis-Plus**（`mybatis-plus-spring-boot3-starter` 3.5.5+） | C3-2 推荐 |
| 鉴权 | **JWT + RBAC**，BCrypt(10)，双 Token（access 2h / refresh 7d），Caffeine 登出黑名单 | D7/C4 |
| 文档 | **SpringDoc OpenAPI 3**（dev 开放 / prod 关闭） | C12 |
| 缓存 | **Spring Cache + Caffeine**（无 Redis 时的既定方案） | C7 推荐 |
| 异步 | @Async 自定义线程池 + **JDK 21 虚拟线程** + Spring Event（AFTER_COMMIT） | C8 推荐 |
| 定时任务 | @Scheduled（按需） | C9 |
| 可观测 | Logback 按天滚动 + MDC TraceId + Actuator（prod 仅 health） | C10 |
| 工程效率 | Lombok(≥1.18.30) + MapStruct + BaseEntity + 多环境 yml | C15 |
| 测试 | JUnit 5 + Mockito + AssertJ + MockMvc + **H2 测试库**（`MODE=MySQL`） | C14 |
| 交付 | `build.bat`/`run.bat`（内注 `JAVA_HOME=jdk-21`）+ fat jar + README + .gitignore + .editorconfig；Dockerfile 备用 | C13 |

### 1.2 业务域（D1）

上一轮已呈报 **AI 体检管理系统**（自定义域，非候选 A–D），核心域划分：

| 域 | 内容 |
|---|---|
| 系统管理 | 用户/角色/菜单/机构 |
| 预约 | 套餐/排班时段/预约单 |
| 体检流程 | 登记/单项检查结果/总检 |
| 报告与 AI | 报告生成/AI 解读（异步任务）/对话问答 |
| 档案与随访 | 健康档案/历史指标趋势/随访提醒 |

**目录规划**：单模块 `ai-health-checkup`，包结构 `com.medcheck/{common, ai, modules/{system,appointment,examination,report,archive,followup}, job}`；前端另立 `ai-health-checkup-ui`（Vue3+Vite，后置）。

**数据库规划**：MySQL 8.0 语法，16 张表（系统 6 + 预约 3 + 流程 2 + 报告/AI 4 + 档案/随访 4 左右），统一 `id/created_at/updated_at/deleted` 基础字段，`schedule_slot` 唯一索引防超卖。

> ⚠️ 状态标记：用户已授权推进步骤 5，视为**方向认可**；但建表脚本落地前仍需确认第二节缺失项 M1–M4。

### 1.3 L1 平台级场景（必定实现）

SC-01 注册 / SC-02 登录 / SC-03 鉴权访问 / SC-04 刷新登出 / SC-05 用户列表 / SC-06 用户管理 / SC-07 角色分配 / SC-08 业务 CRUD（数据权限模板）/ SC-09 统一异常 / SC-10 健康检查与文档。验收判据见 BUSINESS.md §1.4。

---

## 二、缺失项（Missing，阻塞后续执行）

| # | 缺失项 | 阻塞步骤 | 默认兜底方案（未提供时按此执行） |
|---|---|---|---|
| **M1** | **MySQL 账号/密码**（本机 8.2@3309 运行中） | 数据库脚本执行、local Profile 验证 | dev 用 H2 兜底，`application-local.yml` 留 `${DB_URL}/${DB_USERNAME}/${DB_PASSWORD}` 占位 |
| **M2** | **LLM API 凭据与端点**（AI 解读/对话依赖外部大模型） | AI 模块联调 | 定义 `AiClient` 接口 + Mock 实现（返回模板化解读文案），真实现走 `${AI_API_KEY}` 环境变量，失败降级为预置文案 |
| **M3** | **JWT 密钥** | 启动（安全项） | 默认开发密钥仅用于 dev，`prod` 强制 `${JWT_SECRET}`，未设置则启动失败（fail-fast） |
| **M4** | **项目落地路径**（D3）：沙箱内还是 `G:\1_java\` | 阶段 1 建目录 | 先建在沙箱 `workspace/ai-health-checkup/`，验收后授权迁移 |
| **M5** | 前端形态确认（D4）：纯 API 还是 Vue3 | 第 5–6 阶段 | 默认纯 REST API，前端后置且可选 |
| **M6** | 是否启动 Docker Desktop | Testcontainers/镜像实测 | 默认不依赖，Dockerfile 只写不测 |
| **M7** | 角色模型取舍：五级 RBAC 是否沿用 | 权限实现 | 沿用五级，业务角色（医生/护士/客服）映射为 USER 之上的业务权限标识 |

---

## 三、冲突点与不一致（Conflicts）

| # | 冲突 | 详情 | 裁定 |
|---|---|---|---|
| **C1** | **环境结论过时** | `CLARIFICATION.md` 写「无 MySQL CLI / Docker 可用 / 无 Node」，`SCOPE.md` 实测推翻：MySQL 双实例运行中、Node v22.20.0 可用、Docker daemon 未运行 | 以 **SCOPE.md §零** 实测为准；CLARIFICATION 相关行视为废弃 |
| **C2** | **Redis 依赖 vs 零依赖原则** | 上一轮体检规划提到 Redis 与「500 并发」；但 BUSINESS G1 要求零外部依赖，且本机无 Redis | **去掉 Redis**：缓存/黑名单/幂等一律 Caffeine；并发目标回落到 BUSINESS §五的 **≥100**（NFR 原值），500 不作为验收线 |
| **C3** | **LLM 外部依赖 vs 零依赖开箱跑** | AI 解读需要外部 API，与 G1 冲突 | 用「接口 + Mock 实现 + Profile 切换」隔离：无凭据时跑 Mock，验收不依赖外网 |
| **C4** | **角色模型两套** | BUSINESS 五级角色（ANONYMOUS/USER/MODERATOR/ADMIN/SUPER_ADMIN） vs 体检业务角色（管理员/医生/护士/客服） | 合并：系统权限用五级 RBAC；业务角色作为扩展属性（如 `sys_user.user_type` 或业务角色表），不做两套权限体系 |
| **C5** | **数据库版本口径** | 规划写「MySQL 8.0」，本机是 8.2（Innovation 版）与 5.7 | 按 8.0 语法编写脚本，实测连 **8.2@3309**；5.7 仅作兼容参考 |
| **C6** | **原候选域 A–D 作废** | BUSINESS/SCOPE 围绕 A–D 展开，现方向已改为体检系统 | A–D 相关章节仅作方法论参考，不再作为选项 |

---

## 四、后续自动执行所需上下文（Execution Context）

### 4.1 环境事实（执行任何构建命令前必须遵守）

```
JAVA_HOME 全局指向 JDK 8 → 所有 mvn 调用必须经脚本注入：
  set "JAVA_HOME=C:\Program Files\Java\jdk-21"
Maven platform encoding = GBK → pom 必须显式三处 UTF-8 + .editorconfig
已占用端口：3306 / 3309 / 33060 → 应用端口用 8080
MySQL 8.2 @ localhost:3309（账号待提供，M1）
Docker daemon 未运行 → 不依赖任何容器
Node v22.20.0 / pnpm 11.22.0 可用（前端若做）
```

### 4.2 技术红线（写代码时强制检查清单）

1. Boot 3 坐标：`mybatis-plus-spring-boot3-starter`、Knife4j 若用则 `jakarta` 版；**禁用 Springfox**
2. Lombok ≥ 1.18.30；MapStruct 与 Lombok 共存需 `annotationProcessorPaths` 顺序 + `lombok-mapstruct-binding`
3. MP 分页插件 `PaginationInnerInterceptor` 显式注册（否则静默失效）
4. 全局异常三类校验异常分别处理；兜底 500 不返回堆栈但日志记全栈
5. 分页 `size` 上限 100；`@Async` 必须自定义线程池 + 异常处理器
6. MySQL 连接串带 `serverTimezone=Asia/Shanghai&characterEncoding=utf8`
7. 金额 `BigDecimal`；敏感字段（身份证/手机号）脱敏出参；密码绝不进日志/响应
8. 实体/DTO/VO 分离，禁实体直接出参
9. 401 与 403 严格区分；登录失败统一模糊提示（防用户名枚举）
10. 防自锁：禁禁用/删除自己、禁撤销自己的 SUPER_ADMIN

### 4.3 执行顺序（后续步骤依赖）

```
阶段1: Maven 骨架 + 建表脚本(01_schema.sql/02_init_data.sql) + 多环境配置
阶段2: L1 平台层（安全/异常/响应/日志）——对应 SC-01~SC-04, SC-09, SC-10
阶段3: 系统管理模块（用户/角色/机构）——对应 SC-05~SC-07
阶段4: 业务模块（预约→流程→报告→档案→随访）——每模块复用 SC-08 模板
阶段5: AI 模块（AiClient 接口 + Mock + 异步任务表）
阶段6: 测试/交付物/前端（可选）
```

### 4.4 验收基线

- `build.bat` BUILD SUCCESS；`run.bat` 启动后 `/actuator/health` UP
- Swagger UI（dev）可调试全部接口；中文全链路无乱码
- 登录→Token→受保护接口全链路通；401/403/400 语义正确
- 单测 + MockMvc 集成测试全绿（H2）

---

## 五、待用户拍板清单（最小集）

| # | 问题 | 可简答 |
|---|---|---|
| Q1 | 提供 MySQL 8.2@3309 账号密码？（无则 H2 兜底） | 有/无 |
| Q2 | 提供 LLM API（Key+端点）？（无则 Mock 兜底） | 有/无 |
| Q3 | 项目先建在沙箱 `workspace/ai-health-checkup/` 可以吗？ | 可/迁 G:\1_java |
| Q4 | 冲突裁定 C2–C4（去 Redis、AI Mock 隔离、角色合并）认可？ | 认可/调整 |

> 未回复项一律按第二节「默认兜底方案」自动执行，不阻塞。
