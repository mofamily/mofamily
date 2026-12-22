# 功能范围候选清单（Java Web 常见能力全景）

> 步骤 3 产出 | 生成时间：2026-10-09 21:52（**基于实测环境**）
> 前置文档：`CLARIFICATION.md`（D1–D7 待拍板）、`BUSINESS.md`（业务目标 / 角色 / 场景）
> 本文档回答：**Java Web 有哪些能力可选、每项本机能不能做、代价多大、推荐怎么选**

---

## 零、实查修正：三项环境事实推翻了我先前的结论

> ⚠️ **重要**：以下三条曾写入 `CLARIFICATION.md` 第一节与 `BUSINESS.md` 第六节，均属**错误结论**，已同步修正。此处留档，说明为何必须每次实查。

| # | 我先前写的（错） | 实测真相 | 对功能范围的影响 |
|---|---|---|---|
| **1** | 「MySQL CLI 未安装 / 不在 PATH → 需 H2 或 Docker 替代」 | ❌ **本机有两个 MySQL 实例正在运行**：<br>`mysql57_3306` → PID 8596，`STATE: RUNNING`，端口 **3306**<br>`mysql82_3309` → PID 10152，`STATE: RUNNING`，端口 **3309**（+ 33060 X Protocol） | **D5 无需妥协**。可直接连真 MySQL 验证，H2 降级为「单元测试专用」而非「唯一选择」 |
| **2** | 「Docker 29.8.0 ✅ 可一键起 MySQL 8」 | ❌ **CLI 已装但 daemon 未运行**：<br>`failed to connect to npipe:////./pipe/dockerDesktopLinuxEngine`<br>`open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified` | **docker-compose / Testcontainers / MinIO / ES / Redis 容器当前全部不可用**。需你先启动 Docker Desktop 才解锁 |
| **3** | 「Node.js env_check 未检出 → 做 Vue 需先装环境」 | ❌ **Node 已装且版本很新**：<br>node **v22.20.0**、npm **10.9.3**、pnpm **11.22.0**，位于 `D:\app\nvm\nodejs`（nvm 管理，故 env_check 漏检） | **D4 前后端分离完全可行**，Vue3 + Vite 可直接构建，无需任何安装 |

**补充实测：**

| 项 | 结果 |
|---|---|
| Redis | ❌ **确无**。`redis-server` 不在 PATH，6379 端口未监听 |
| MongoDB / ES | ❌ 均无 |
| JDK | ✅ jdk-11 / jdk-17 / **jdk-21** / jdk1.8.0_281 |
| `JAVA_HOME` | ⚠️ 仍指向 **jdk1.8.0_281**（Boot 3 直接 `mvn` 必失败） |
| Maven encoding | ⚠️ **GBK** |
| 端口占用 | 3306、3309、33060 已被 MySQL 占用 → **应用端口须避开**，建议 **8080**（未占用） |

**这三条修正直接改变了 C1 / C3 / C5 / C6 / C7 / C8 / C13 / C14 八个能力域的可行性判断。**

---

## 一、能力全景图（15 个能力域）

| 编号 | 能力域 | 本机可行性 | 默认取舍 |
|---|---|---|---|
| **C1** | 页面 / 前端渲染 | ✅ 全可行（Node 已装） | 待定 D4 |
| **C2** | REST 接口基础能力 | ✅ 全可行 | **必做核心** |
| **C3** | 数据持久化与实体 | ✅ 全可行（MySQL 现成） | **必做核心** |
| **C4** | 认证与授权 | ✅ 全可行 | **必做核心** |
| **C5** | 文件上传下载 | ⚠️ 仅本地存储可行（MinIO 需 Docker） | 可选 |
| **C6** | 搜索 | ⚠️ SQL LIKE / MySQL 全文索引可行；**ES 不可行** | 可选 |
| **C7** | 缓存 | ⚠️ Caffeine 可行；**Redis 不可行** | 建议做（Caffeine） |
| **C8** | 异步 / 事件 / 消息 | ⚠️ @Async + 虚拟线程可行；**MQ 不可行** | 建议做 |
| **C9** | 定时任务 | ✅ @Scheduled 可行；XXL-JOB 不可行 | 可选 |
| **C10** | 可观测性与审计 | ✅ 日志 + Actuator 可行；Prometheus/SkyWalking 不可行 | **建议做** |
| **C11** | 参数校验与异常处理 | ✅ 全可行 | **必做核心** |
| **C12** | 接口文档 | ✅ SpringDoc / Knife4j 可行；**Springfox 不可用** | **必做核心** |
| **C13** | 构建与部署交付 | ⚠️ 脚本 + jar 可行；Docker 镜像需先启 daemon | **必做核心** |
| **C14** | 测试 | ⚠️ JUnit/Mockito/MockMvc 可行；**Testcontainers 不可行** | **建议做** |
| **C15** | 工程效率与代码质量 | ✅ 全可行 | **建议做** |

---

## 二、逐域候选方案详解

### C1 页面 / 前端渲染

| 方案 | 依赖 | 本机可行性 | 工作量 | 说明 |
|---|---|---|---|---|
| **C1-a** 纯 REST API，无页面 | 无 | ✅ | ⭐ | 最轻，Swagger 即调试界面 |
| **C1-b** Thymeleaf 服务端渲染 | 无（Boot starter） | ✅ | ⭐⭐ | 单工程含页面，部署最简单 |
| **C1-c** 静态 HTML + Axios 轻量页 | 无 | ✅ | ⭐⭐ | 放 `src/main/resources/static`，零构建 |
| **C1-d** Vue3 + Vite + Element Plus 独立前端 | Node ✅ **v22.20.0** | ✅ **现已可行** | ⭐⭐⭐⭐ | 现代主流，后台管理首选 |
| **C1-e** React + Ant Design | Node ✅ | ✅ | ⭐⭐⭐⭐ | 同上，生态差异 |
| **C1-f** Vue2 + Element UI | Node ✅ | ⚠️ | ⭐⭐⭐ | Vue2 **已 EOL**，不建议新项目 |

**关键坑：**
- 前后端分离必须配 **CORS**，否则浏览器跨域拦截（开发期 Vite 代理可绕过，生产必须服务端配）
- 若选 C1-d/e，前端工程**建议独立目录**（如 `frontend/`），不要混进 Maven 构建，除非用 `frontend-maven-plugin`（会拖慢构建且易踩 Node 版本坑）
- Thymeleaf 与 JWT 无状态架构**理念冲突**：服务端渲染天然依赖 Session，硬套 JWT 会很别扭。若选 C1-b，认证建议改用 Session 而非 JWT

**推荐：** 目标是「Java Web 后端」→ **C1-a**；想同时要界面且部署简单 → **C1-b（但认证改 Session）**；想要现代后台 → **C1-d**（Node 已就绪，可行）

---

### C2 REST 接口基础能力

| 子能力 | 候选方案 | 必要性 | 工作量 |
|---|---|---|---|
| **统一响应体** | `Result<T>{code,message,data,timestamp,errors}` | 🔴 **必做** | ⭐ |
| **接口版本管理** | URL 版本 `/api/v1/**`（推荐）vs 请求头版本 | 🟡 建议 | ⭐ |
| **统一分页契约** | 请求 `{page,size,sort}` → 响应 `{records,total,page,size,pages}` | 🔴 **必做** | ⭐ |
| **参数校验** | `spring-boot-starter-validation` + 分组校验 | 🔴 **必做**（见 C11） | ⭐ |
| **CORS 跨域** | `CorsConfigurationSource` Bean（**不要用 `@CrossOrigin` 散落各处**） | 🔴 前后端分离必做 | ⭐ |
| **幂等性** | 唯一索引兜底 / Token 机制 / `@Idempotent` 注解 + Caffeine | 🟡 涉及「提交订单」类写操作时必做 | ⭐⭐⭐ |
| **接口限流** | ① Guava RateLimiter（单机）② Bucket4j ③ Resilience4j ④ 自研注解 + Caffeine | 🟢 可选 | ⭐⭐ |
| **HTTP 缓存** | `ETag` / `Cache-Control`（ShallowEtagHeaderFilter） | 🟢 可选 | ⭐⭐ |
| **请求日志** | Filter/Interceptor 记录 method+uri+耗时+traceId | 🟡 建议 | ⭐⭐ |
| **HATEOAS** | spring-hateoas | ❌ **不建议**，国内几乎不用，徒增复杂度 | — |

**关键坑：**
- **分页 `size` 必须设上限**（建议 100），否则 `size=999999` 一次拉全表直接拖垮服务
- 统一响应体**不要包裹 Swagger 的 `/v3/api-docs`**，否则 Swagger UI 解析失败
- `@CrossOrigin` 加在每个 Controller 上极易遗漏，应集中配置

**推荐：** 必做 5 项（统一响应体、版本、分页、CORS、请求日志）+ 幂等性视 D1 而定 + 限流可选

---

### C3 数据持久化与实体

#### C3-1 数据库选型（**实测已改变结论**）

| 方案 | 本机可行性 | 说明 |
|---|---|---|
| **MySQL 8.2 @ 3309** | ✅ **正在运行，可直接连** | **推荐主库**。注意 8.2 是 Innovation 创新版非 LTS |
| **MySQL 5.7 @ 3306** | ✅ 正在运行 | 兼容老项目场景；5.7 **已 EOL**（2023-10） |
| **H2 内存库** | ✅ 零依赖 | **推荐用于单元测试 / 快速演示**，非唯一选择 |
| Docker MySQL | ❌ daemon 未运行 | 需先启 Docker Desktop，**且本机已有 MySQL，无必要** |
| PostgreSQL | ❌ 未检出 | — |

> **修正后的最优策略：** `dev` Profile 用 **H2**（保证任何人克隆下来零依赖能跑，服务 G1）；`local` Profile 用 **本机 MySQL 8.2@3309**（真实验证）；`prod` Profile 走环境变量注入。**三个 Profile，业务代码零改动。**

#### C3-2 ORM 选型

| 方案 | Boot 3 适配 | 特点 | 推荐度 |
|---|---|---|---|
| **MyBatis-Plus** | ✅ 需用 **`mybatis-plus-spring-boot3-starter`** | SQL 可控、CRUD 免写、国内主流、自带分页/逻辑删除/自动填充 | ⭐⭐⭐⭐⭐ **推荐** |
| **Spring Data JPA** | ✅ 原生支持 | 实体驱动、自动建表、少写 SQL | ⭐⭐⭐⭐ |
| **原生 MyBatis** | ✅ | 全手写 XML，最灵活但最繁 | ⭐⭐⭐ |
| **JdbcTemplate** | ✅ | 最轻，无 ORM 抽象 | ⭐⭐ |
| **Fluent MyBatis / MyBatis-Flex** | ✅ | 新锐，生态较小 | ⭐⭐ |

> 🚨 **Boot 3 依赖坐标陷阱（真实高频坑）：**
> | 库 | Boot 2 坐标（❌ 用在 Boot 3 会失败） | Boot 3 正确坐标 |
> |---|---|---|
> | MyBatis-Plus | `mybatis-plus-boot-starter` | **`mybatis-plus-spring-boot3-starter`**（3.5.5+） |
> | Knife4j | `knife4j-openapi3-spring-boot-starter` | **`knife4j-openapi3-jakarta-spring-boot-starter`** |
> | Druid | `druid-spring-boot-starter` | **`druid-spring-boot-3-starter`** |
> | PageHelper | 旧版本 | `pagehelper-spring-boot-starter` **1.4.6+** |
>
> 根因：Boot 3 基于 **Jakarta EE 9+**，包名从 `javax.*` 全面迁到 `jakarta.*`，所有含 Servlet/JPA/Validation API 的库都必须换 Jakarta 版本。**这是 Boot 3 迁移最集中的坑点。**

#### C3-3 数据层增强能力

| 子能力 | 实现 | 必要性 | 说明 |
|---|---|---|---|
| **逻辑删除** | MP `@TableLogic` + `deleted` 字段 | 🔴 建议 | 保留审计痕迹，避免外键悬挂 |
| **自动填充审计字段** | MP `MetaObjectHandler` 填 `createdAt/updatedAt/createdBy` | 🔴 **必做** | `createdBy` 是数据权限的基础 |
| **乐观锁** | MP `@Version` | 🟡 有并发更新时必做 | 库存扣减、余额变更场景刚需 |
| **分页插件** | MP `PaginationInnerInterceptor` | 🔴 必做 | 不配则 `Page` 不生效（**静默失效，极易漏**） |
| **数据库版本管理** | ① Flyway ② Liquibase ③ 手工 `schema.sql` | 🟡 建议 Flyway | 手工 SQL 在多人协作/多环境下必然失控 |
| **连接池** | HikariCP（Boot 默认，✅ 推荐）/ Druid（带监控页） | 🔴 必做 | Druid 监控页需额外配安全，否则裸奔 |
| **多数据源** | `dynamic-datasource-spring-boot3-starter` | 🟢 可选 | 单库项目属过度设计 |
| **读写分离 / 分库分表** | ShardingSphere | ❌ **不建议** | 数据量远未达到 |
| **实体与 VO/DTO 分离** | MapStruct 转换 | 🔴 **必做** | 实体直接出参会泄漏 `password`、`deleted` 等字段 |

**关键坑：**
- **MySQL 8 驱动类名**是 `com.mysql.cj.jdbc.Driver`（旧 `com.mysql.jdbc.Driver` 已废弃）
- **连接串必带** `useUnicode=true&characterEncoding=utf8&serverTimezone=Asia/Shanghai`，否则中文乱码 + 时间差 8 小时
- **金额字段必须 `DECIMAL` + Java `BigDecimal`**，用 `double` 必然出现 `0.1+0.2≠0.3` 类精度事故
- **MySQL 全文索引搜中文需 `WITH PARSER ngram`**（5.7.6+ 支持），默认分词器对中文无效

**推荐：** MySQL 8.2@3309 + MyBatis-Plus（Boot3 坐标）+ HikariCP + Flyway + 逻辑删除 + 自动填充 + 分页插件 + MapStruct

---

### C4 认证与授权

| 方案 | 特点 | 本机可行性 | 推荐度 |
|---|---|---|---|
| **JWT + Spring Security 6** | 无状态、前后端分离标配、可水平扩展 | ✅ | ⭐⭐⭐⭐⭐ **推荐** |
| **Session + Spring Security** | 有状态、Thymeleaf 场景自然、需处理会话固定/并发 | ✅ | ⭐⭐⭐⭐（配 C1-b 时首选） |
| **Sa-Token** | 国产轻量、API 友好、上手极快、文档中文 | ✅ | ⭐⭐⭐⭐ |
| **OAuth2 / 第三方登录** | 微信/GitHub 登录，需外网 + 申请 AppID | ⚠️ 需外部凭据 | ⭐⭐ |
| **Shiro** | 老牌，但 **Boot 3 适配滞后** | ⚠️ | ⭐⭐ 不建议新项目 |

#### 权限模型候选

| 模型 | 说明 | 适用 |
|---|---|---|
| **RBAC**（角色-权限） | `user → role → permission`，已在 `BUSINESS.md` 设计五级角色 | ✅ **推荐**，覆盖绝大多数系统 |
| **ABAC**（属性） | 基于属性动态判定，灵活但复杂难调试 | ❌ 过度设计 |
| **ACL**（资源级） | 每资源单独授权表 | 仅网盘/协作文档类需要 |

#### 授权实现粒度

| 粒度 | 实现 | 说明 |
|---|---|---|
| **接口级（垂直权限）** | `@PreAuthorize("hasRole('ADMIN')")` | 拦截「低权调高权接口」 |
| **数据级（水平权限）** | Service 层比对 `createdBy == currentUserId` | 拦截「改他人数据」，**最易漏且危害最大** |
| **字段级** | `@JsonView` / VO 裁剪 | 隐藏敏感字段 |

#### 辅助能力

| 子能力 | 实现 | 必要性 |
|---|---|---|
| **密码加密** | BCrypt（强度 10） | 🔴 必做，**绝不用 MD5/SHA1** |
| **Token 黑名单（登出）** | Caffeine 内存缓存，TTL=剩余有效期 | 🔴 必做（JWT 无法主动作废） |
| **Token 刷新** | 双 Token（access 2h + refresh 7d） | 🟡 建议 |
| **图形验证码** | EasyCaptcha / Kaptcha | 🟢 可选 |
| **登录失败锁定** | Caffeine 计数，5 次失败锁 15 分钟 | 🟢 可选（防暴力破解） |
| **单点登录 SSO** | CAS / OAuth2 Server | ❌ 不建议，单体项目无必要 |
| **密钥管理** | 环境变量 `${JWT_SECRET:默认值}` | 🔴 必做，**禁止硬编码入库** |

**关键坑：**
- **401 与 403 必须严格区分**：401=未认证（没登录/Token 失效），403=已认证但无权限。混用会导致前端无法判断该跳登录页还是提示无权限
- **JWT 密钥泄漏 = 全站沦陷**（可伪造任意用户 Token），必须走环境变量且 `.gitignore` 覆盖本地配置
- **无状态 JWT 的登出悖论**：不实现黑名单，「登出」只是前端删 Token，服务端仍认，Token 到期前一直有效
- **`SecurityContext` 在 `@Async` 线程中默认丢失**，需配 `DelegatingSecurityContextAsyncTaskExecutor`

**推荐：** JWT + Spring Security 6 + RBAC + BCrypt + Caffeine 黑名单 + 双 Token + 数据级权限校验

---

### C5 文件上传下载

| 方案 | 依赖 | 本机可行性 | 工作量 | 说明 |
|---|---|---|---|---|
| **C5-a** 本地磁盘存储 | 无 | ✅ **可行** | ⭐⭐ | 存 `./uploads/`，简单直接；缺点：多实例部署无法共享 |
| **C5-b** MinIO 对象存储 | Docker ❌ 或独立部署 | ⚠️ **当前不可用** | ⭐⭐⭐ | S3 兼容，自建首选，但需先启 Docker daemon |
| **C5-c** 阿里云 OSS / 七牛 / 腾讯 COS | 外网 + AccessKey | ⚠️ 需你提供凭据 | ⭐⭐ | 生产常用，本地无法验证 |
| **C5-d** 数据库存 BLOB | 无 | ✅ 但 ❌ **不推荐** | ⭐ | 撑大库体积、拖慢备份、无法用 CDN |

#### 配套子能力

| 子能力 | 实现 | 必要性 | 说明 |
|---|---|---|---|
| **大小限制** | `spring.servlet.multipart.max-file-size` | 🔴 必做 | 默认仅 **1MB**，不改则稍大文件直接失败 |
| **类型白名单** | 校验扩展名 **+ 魔数（Magic Number）** | 🔴 必做 | 只校验扩展名可被改名绕过，上传 `.jsp` 可致 RCE |
| **文件名重命名** | UUID + 原扩展名 | 🔴 必做 | 防路径穿越（`../../`）与中文名乱码 |
| **图片缩略图** | Thumbnailator | 🟢 可选 | 列表页用缩略图省带宽 |
| **断点续传 / 分片** | 前端切片 + 后端合并 | ❌ 不建议 | 复杂度陡增，非核心诉求 |
| **下载防盗链** | 临时签名 URL（HMAC + 过期时间） | 🟢 可选 | — |
| **静态资源映射** | `WebMvcConfigurer.addResourceHandlers` | 🔴 若做 C5-a 必做 | 否则上传后无法通过 URL 访问 |

**关键坑：**
- **`spring.servlet.multipart.max-file-size` 默认 1MB**，这是最高频的「上传莫名失败」原因
- **上传目录绝不能在 Web 可执行路径下**，且必须禁用其脚本执行权限
- **本地存储 + 逻辑删除**要配套：删记录时是否删物理文件需明确策略（建议保留，便于恢复）

**推荐：** 若 D1 需要文件（如图书封面、文章配图、员工头像）→ **C5-a 本地存储**（零依赖可验证），并**预留 `FileStorage` 接口**，后续可无缝切 MinIO/OSS。若不需要 → 本期不做

---

### C6 搜索

| 方案 | 依赖 | 本机可行性 | 能力 | 工作量 |
|---|---|---|---|---|
| **C6-a** SQL `LIKE '%kw%'` | 无 | ✅ | 弱：左模糊**索引失效**全表扫描，无相关度排序 | ⭐ |
| **C6-b** MySQL **FULLTEXT + ngram** | MySQL 5.7.6+ ✅ **本机有 8.2** | ✅ **可行且被低估** | 中：支持中文分词、相关度排序（`MATCH...AGAINST`） | ⭐⭐ |
| **C6-c** Elasticsearch | Docker ❌ 或独立安装 ❌ | ❌ **当前不可用** | 强：分词、聚合、高亮、拼音、纠错 | ⭐⭐⭐⭐⭐ |
| **C6-d** 内嵌 Lucene | 无（纯 Java 依赖） | ✅ 但 ❌ 不推荐 | 中，需自建索引维护逻辑，重 | ⭐⭐⭐⭐ |
| **C6-e** Redis 搜索 | ❌ 无 Redis | ❌ | — | — |

#### 搜索增强子能力

| 子能力 | 实现 | 可行性 |
|---|---|---|
| **多字段联合搜索** | `WHERE name LIKE ? OR author LIKE ? OR isbn LIKE ?` | ✅ |
| **搜索条件动态拼接** | MP `QueryWrapper` 条件构造器 | ✅ |
| **拼音搜索** | pinyin4j（「tushu」→「图书」） | ✅ 零依赖 |
| **搜索结果高亮** | 前端标记 / ES 原生 highlight | ⚠️ ES 不可用则前端做 |
| **搜索建议 / 自动补全** | 前缀匹配 + 缓存热词 | ✅ |
| **热词统计** | 搜索日志表 + 定时聚合 | ✅ |

**关键坑：**
- **`LIKE '%kw%'` 左模糊导致索引完全失效**，数据量上万后必然慢查询。这是 C6-a 的硬伤
- **MySQL 全文索引搜中文必须 `WITH PARSER ngram`**，否则建了索引也搜不到中文
- **ES 与 MySQL 数据同步**是引入 ES 后最大的复杂度来源（双写不一致 / Canal 订阅 binlog），远超「装个 ES」本身

**推荐：** **C6-a + C6-b 组合**。列表页多条件筛选走 `LIKE`（配合右模糊或限定字段），全文检索走 MySQL FULLTEXT + ngram。**本机 MySQL 8.2 已就绪，C6-b 完全可落地，无需 ES。** 数据量到百万级再考虑 ES

---

### C7 缓存

| 方案 | 依赖 | 本机可行性 | 说明 |
|---|---|---|---|
| **C7-a** Caffeine 本地缓存 | 无 | ✅ **推荐** | 性能最强的 JVM 本地缓存，W-TinyLFU 淘汰 |
| **C7-b** Spring Cache 抽象 + Caffeine | 无 | ✅ **推荐** | `@Cacheable` 注解式，切换实现无需改业务代码 |
| **C7-c** Redis | ❌ **本机无 Redis，Docker daemon 未运行** | ❌ **当前不可用** | 分布式缓存、支持多实例共享 |
| **C7-d** Ehcache | 无 | ✅ | 老牌，Caffeine 已更优 |
| **C7-e** HashMap 手撸 | 无 | ⚠️ | 无淘汰策略 → **必然内存泄漏**，禁用 |

#### 典型缓存场景

| 场景 | 收益 | 风险 |
|---|---|---|
| **JWT 黑名单**（SC-04） | 🔴 刚需，TTL 自动过期正好契合 | 无 |
| **角色权限缓存** | 高，每请求都查库开销大 | 权限变更后需主动失效 |
| **字典 / 配置数据** | 高，几乎不变 | 无 |
| **热点业务数据** | 中 | 一致性 |
| **接口结果缓存** | 中 | 脏读 |

**关键坑：**
- **缓存三兄弟必须提前设计**：
  - **穿透**（查不存在的 key）→ 空值缓存 / 布隆过滤器
  - **击穿**（热点 key 过期瞬间）→ 互斥锁 / 逻辑过期
  - **雪崩**（大量 key 同时过期）→ TTL 加随机抖动
- **本地缓存多实例不一致**：Caffeine 是进程内的，多副本部署时各节点缓存独立，权限变更无法广播失效。**这是选 C7-a 而非 Redis 的固有代价，单体部署无影响**
- **`@Cacheable` 同类内部调用失效**（Spring AOP 代理机制），必须跨 Bean 调用

**推荐：** **C7-b（Spring Cache + Caffeine）**。零依赖、单体场景足够，且 JWT 黑名单本就需要它。**若你启动 Docker Desktop 或本地装 Redis，可平滑切 C7-c**（Spring Cache 抽象的价值所在）

---

### C8 异步 / 事件 / 消息

| 方案 | 依赖 | 本机可行性 | 适用 |
|---|---|---|---|
| **C8-a** `@Async` + `ThreadPoolTaskExecutor` | 无 | ✅ | 发邮件、写日志等非阻塞任务 |
| **C8-b** **JDK 21 虚拟线程** | JDK 21 ✅ **本机有** | ✅ **推荐，独有优势** | `spring.threads.virtual.enabled=true` 一行开启，高并发 IO 场景吞吐量质变 |
| **C8-c** Spring Event（`ApplicationEventPublisher`） | 无 | ✅ **推荐** | 进程内解耦：注册后发欢迎邮件、下单后扣库存通知 |
| **C8-d** RabbitMQ / Kafka / RocketMQ | ❌ 需中间件，Docker daemon 未运行 | ❌ **当前不可用** | 跨服务、削峰、可靠投递 |
| **C8-e** CompletableFuture 编排 | 无 | ✅ | 多接口并行调用后聚合 |

**关键坑：**
- **`@Async` 默认线程池是 `SimpleAsyncTaskExecutor`，不复用线程、无队列上限**，高并发下会创建海量线程直至 OOM。**必须自定义 `ThreadPoolTaskExecutor`**（核心数、队列容量、拒绝策略）
- **`@Async` 同类内部调用失效**（同 `@Cacheable`，AOP 代理机制）
- **`@Async` 方法中的异常会被吞掉**，必须配 `AsyncUncaughtExceptionHandler`
- **Spring Event 默认同步执行**，要异步需叠加 `@Async`；且**默认无事务绑定**，事务回滚后事件已发出 → 用 `@TransactionalEventListener(phase = AFTER_COMMIT)`
- **虚拟线程不适用于 CPU 密集型**任务，且**不能与 `synchronized` 长时间持有配合**（会 pin 载体线程，JDK 21 已知限制，JDK 24 已改善）

**推荐：** **C8-a + C8-b + C8-c**。特别是 **C8-b 虚拟线程是选 JDK 21 而非 JDK 8 的直接收益**，一行配置即可，值得开

---

### C9 定时任务

| 方案 | 依赖 | 本机可行性 | 说明 |
|---|---|---|---|
| **C9-a** `@Scheduled` + cron | 无 | ✅ **推荐** | 单体项目完全够用 |
| **C9-b** Quartz | 需建 11 张表 | ✅ 但偏重 | 支持持久化、集群、动态调度 |
| **C9-c** XXL-JOB | ❌ 需独立部署调度中心 | ❌ | 分布式任务调度，可视化管理 |
| **C9-d** ShedLock | 无 | ✅ | 给 `@Scheduled` 加分布式锁，防多实例重复执行 |

**典型场景：** 逾期图书扫描、超时未支付订单自动取消、考勤月报生成、缓存预热、日志清理

**关键坑：**
- **`@Scheduled` 默认单线程串行**，一个任务卡住会阻塞所有任务 → 配 `TaskScheduler` 线程池
- **多实例部署会重复执行** → 需 ShedLock 或数据库乐观锁

**推荐：** D1 若含「逾期统计」「订单超时」→ **C9-a**；否则本期不做

---

### C10 可观测性与审计

| 子能力 | 实现 | 本机可行性 | 必要性 |
|---|---|---|---|
| **结构化日志** | Logback + 按天滚动 + 大小切分 | ✅ | 🔴 必做 |
| **TraceId 全链路** | Filter 生成 → MDC → 日志 pattern `%X{traceId}` | ✅ | 🔴 **强烈建议**，排障效率天壤之别 |
| **健康探活** | Actuator `/actuator/health` | ✅ | 🔴 必做 |
| **运行指标** | Actuator `/metrics` + Micrometer | ✅ | 🟡 建议 |
| **Prometheus + Grafana** | 需部署 | ❌ daemon 未运行 | 🟢 可选 |
| **链路追踪** | SkyWalking / Zipkin | ❌ 需部署 | 🟢 可选 |
| **操作审计日志** | AOP + 自定义 `@AuditLog` 注解 → 落库 | ✅ | 🟡 **建议**（管理系统刚需） |
| **登录日志** | 记录 IP / UA / 时间 / 结果 | ✅ | 🟢 可选 |

**关键坑：**
- 🚨 **Actuator 生产环境必须收敛端点**：默认或误配 `management.endpoints.web.exposure.include=*` 会暴露 `/actuator/env`（**泄漏数据库密码、JWT 密钥**）、`/actuator/heapdump`（**可下载整个堆内存，含明文密码**）。**生产只留 `health`**
- **日志必须脱敏**：密码、Token、身份证、手机号。BCrypt 前的明文密码若被打进日志是重大事故
- **MDC 在异步线程中丢失** → 需 `TaskDecorator` 传递

**推荐：** 结构化日志 + **TraceId** + Actuator（仅 health/metrics）+ **操作审计日志**（若 D1 是管理系统）

---

### C11 参数校验与异常处理

| 子能力 | 实现 | 必要性 |
|---|---|---|
| **Bean Validation** | `@NotNull @Size @Email @Pattern` | 🔴 必做 |
| **分组校验** | `Create.class` / `Update.class` 接口分组 | 🟡 建议（新增不传 id、修改必传 id） |
| **嵌套校验** | `@Valid` 级联 | 🟡 建议 |
| **自定义校验注解** | `@ConstraintValidator`（如手机号、身份证号） | 🟢 可选 |
| **全局异常处理** | `@RestControllerAdvice` | 🔴 **必做** |
| **业务异常体系** | `BusinessException` + `ErrorCode` 枚举 | 🔴 **必做** |
| **错误码规范** | 分段编码（如 `A0001` 用户端 / `B0001` 系统 / `C0001` 三方） | 🟡 建议 |

**必须覆盖的异常类型：**

| 异常 | HTTP | 场景 |
|---|---|---|
| `MethodArgumentNotValidException` | 400 | `@RequestBody` 校验失败 |
| `BindException` | 400 | 表单/Query 对象绑定失败 |
| `ConstraintViolationException` | 400 | `@Validated` 方法参数校验失败 |
| `HttpMessageNotReadableException` | 400 | JSON 格式错误 / 类型不匹配 |
| `BusinessException` | 视情况 | 自定义业务异常 |
| `AuthenticationException` | 401 | 未认证 |
| `AccessDeniedException` | 403 | 无权限 |
| `NoResourceFoundException` | 404 | 资源不存在（Boot 3.2+ 新异常类名） |
| `HttpRequestMethodNotSupportedException` | 405 | 方法不支持 |
| `MaxUploadSizeExceededException` | 413 | 上传超限 |
| `Exception`（兜底） | 500 | 未知异常 |

**关键坑：**
- 🚨 **三类校验异常必须分别处理**，只捕获 `MethodArgumentNotValidException` 会导致 `@RequestParam` 校验失败时返回 500 而非 400
- 🚨 **兜底 500 绝不能把堆栈返回给客户端**（信息泄漏），但**必须在日志里记完整堆栈**——两者要分开处理，这是新手最常搞反的地方
- **Boot 3.2+ 静态资源 404 抛 `NoResourceFoundException`**，若不处理会刷大量 500 日志
- **`@RestControllerAdvice` 的 `@ExceptionHandler` 匹配是「最具体优先」**，兜底的 `Exception` handler 不会抢占具体异常

**推荐：** 全部必做项 + 分组校验 + 完整异常映射表

---

### C12 接口文档

| 方案 | Boot 3 适配 | 说明 | 推荐度 |
|---|---|---|---|
| **SpringDoc OpenAPI 3** | ✅ `springdoc-openapi-starter-webmvc-ui` | 官方生态，Swagger UI | ⭐⭐⭐⭐⭐ **推荐** |
| **Knife4j** | ✅ **`knife4j-openapi3-jakarta-spring-boot-starter`** | 基于 SpringDoc，UI 更友好，国内常用，支持离线文档导出 | ⭐⭐⭐⭐⭐ |
| **Springfox（Swagger 2）** | ❌ **完全不可用** | **2020 年后停更，不支持 Boot 3**（`javax`→`jakarta`），强行引入启动即报 `NullPointerException: Cannot invoke "...getPatterns()"` | ❌ **禁用** |
| **手写 Markdown / Apifox / Postman** | — | 易与代码脱节 | 🟢 辅助 |

**关键坑：**
- 🚨 **Springfox 是 Boot 3 项目的头号陷阱**。网上大量老教程用它，复制过来必炸。Boot 3 **只能**用 SpringDoc 或 Knife4j
- **Knife4j 必须选 `jakarta` 版本**，普通版是 Boot 2 的
- **生产环境必须关闭**：`springdoc.api-docs.enabled=false` + `springdoc.swagger-ui.enabled=false`（按 Profile 控制），否则等于给攻击者递接口地图
- **Spring Security 需放行文档路径**（`/swagger-ui/**`、`/v3/api-docs/**`、`/doc.html`），否则 401

**推荐：** **SpringDoc**（或 Knife4j 若要更好 UI），dev 开放 / prod 关闭

---

### C13 构建与部署交付

| 交付物 | 本机可行性 | 说明 |
|---|---|---|
| **`build.bat`（注入 JAVA_HOME=jdk-21）** | ✅ **必做** | 🚨 **不做则构建必失败**（`JAVA_HOME` 指向 JDK 8，Boot 3 需 17+） |
| **`run.bat`** | ✅ 必做 | 同样需注入 JAVA_HOME |
| **可执行 fat jar（`java -jar`）** | ✅ 必做 | 最通用交付形态 |
| **Dockerfile（多阶段构建）** | ⚠️ 可写，**构建需先启 Docker Desktop** | daemon 当前未运行 |
| **docker-compose.yml** | ⚠️ 同上 | **且本机已有 MySQL，compose 起 DB 无必要** |
| **CI/CD（GitHub Actions / Jenkins）** | ⚠️ 需远端环境 | 属团队基建 |
| **README.md** | ✅ **必做** | 环境要求、启动步骤、接口清单、目录说明、常见问题 |
| **`.gitignore`** | ✅ 必做 | 排除 `target/`、`*.iml`、本地配置、上传目录 |
| **`.editorconfig`** | ✅ 必做 | 固化 UTF-8 + 缩进，**治 GBK 乱码** |
| **Maven Wrapper（`mvnw`）** | ⚠️ **不能解决 JDK 问题** | `mvnw` 同样读 `JAVA_HOME`，仍需 build.bat 注入 |

**关键坑（本机特有）：**
- 🚨 **`JAVA_HOME=JDK8` + Maven 只认 `JAVA_HOME`** → 直接敲 `mvn clean package` 构建 Boot 3 **必定失败**，报 `invalid target release: 21` 或 `UnsupportedClassVersionError`。**必须用 build.bat 或改全局 JAVA_HOME**
- 🚨 **Maven `platform encoding: GBK`** → 不显式配 UTF-8，**编译期中文注释乱码、运行期接口返回中文乱码**。必须在 pom 配：
  ```xml
  <properties>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
    <project.reporting.outputEncoding>UTF-8</project.reporting.outputEncoding>
    <maven.compiler.encoding>UTF-8</maven.compiler.encoding>
  </properties>
  ```
- **端口冲突**：3306 / 3309 / 33060 已被 MySQL 占用 → 应用端口用 **8080**（实测未占用）
- **Docker 相关交付物**：可以先把 Dockerfile / compose 写好放进仓库，但**验收时需你启动 Docker Desktop**，否则这部分无法实测

**推荐：** build.bat + run.bat + fat jar + README + .gitignore + .editorconfig **（必做）**；Dockerfile / docker-compose **（写好备用，标注需启 daemon）**

---

### C14 测试

| 方案 | 依赖 | 本机可行性 | 说明 |
|---|---|---|---|
| **JUnit 5** | 无 | ✅ 必做 | Boot 3 默认 |
| **Mockito** | 无 | ✅ 必做 | Service 层单测，mock Mapper |
| **AssertJ** | 无 | ✅ 建议 | 流式断言，比 `assertEquals` 可读性强 |
| **MockMvc** | 无 | ✅ 必做 | Controller 层集成测试，不起真实端口 |
| **`@SpringBootTest`** | 无 | ✅ 建议 | 全上下文测试 |
| **H2 作测试库** | 无 | ✅ **推荐** | 测试 Profile 用 H2，**每次跑测试数据干净** |
| **Testcontainers** | ❌ **需 Docker daemon** | ❌ **当前不可用** | 用真 MySQL 容器测试，最真实但需启 Docker |
| **Jacoco 覆盖率** | 无 | ✅ 可选 | 生成覆盖率报告 |
| **Spring REST Docs** | 无 | 🟢 | 测试驱动生成文档，学习成本高 |

**关键坑：**
- **测试库不要用生产 MySQL**：`@SpringBootTest` 若连真库，跑一次测试就污染一次数据。**测试 Profile 必须用 H2**
- **H2 与 MySQL 方言差异**：H2 需设 `MODE=MySQL`（`jdbc:h2:mem:test;MODE=MySQL`），否则部分 MySQL 语法报错
- **`@Transactional` 测试默认回滚**，这是特性不是 bug；若要验证提交后行为需 `@Rollback(false)`
- **MockMvc 不经过真实 Filter 链**（除非 `@AutoConfigureMockMvc` + Security 配置），测鉴权需注意

**推荐：** JUnit 5 + Mockito + AssertJ + MockMvc + **H2 测试库**。**Testcontainers 待你启 Docker 后可加**

---

### C15 工程效率与代码质量

| 子能力 | 实现 | 必要性 | 说明 |
|---|---|---|---|
| **Lombok** | `@Data @Builder @Slf4j` | 🔴 建议 | 大幅减样板代码；**IDE 需装插件**，否则报红 |
| **MapStruct** | 编译期生成 Entity↔DTO↔VO 转换 | 🟡 **建议** | 比 BeanUtils 反射快得多，且类型安全；**与 Lombok 需配 `annotationProcessorPaths` 顺序** |
| **代码生成器** | MyBatis-Plus Generator | 🟢 可选 | 已有表时批量生成四层代码 |
| **统一基础实体** | `BaseEntity{id, createdAt, updatedAt, createdBy, deleted}` | 🔴 **建议** | 所有实体继承，避免重复字段 |
| **Checkstyle / Spotless** | 代码规范检查 | 🟢 可选 | ⚠️ **需显式配 UTF-8**，否则 GBK 环境下自身就乱码 |
| **`.editorconfig`** | 编辑器统一约定 | 🔴 建议 | 治乱码第一道防线 |
| **多环境配置** | `application-{dev,test,local,prod}.yml` | 🔴 必做 | — |
| **敏感配置外置** | `${DB_PASSWORD:}` 环境变量 | 🔴 必做 | **禁止密码提交进 Git** |
| **`spring-boot-configuration-processor`** | 配置项 IDE 提示 | 🟢 可选 | 自定义 `@ConfigurationProperties` 时有补全 |

**关键坑：**
- **Lombok + MapStruct 共存**必须在 `maven-compiler-plugin` 的 `annotationProcessorPaths` 中**先 Lombok 后 MapStruct**，再加 `lombok-mapstruct-binding`，否则 MapStruct 生成的代码找不到 getter/setter
- **Lombok 版本需匹配 JDK 21**：1.18.30+ 才完整支持 JDK 21，旧版会报 `java.lang.NoSuchFieldError: Class com.sun.tools.javac.tree.JCTree$JCImport does not have member field 'com.sun.tools.javac.tree.JCTree qualid'`
- **`@Data` 用在 JPA 实体上会因 `equals/hashCode` 触发懒加载死循环**，应用 `@Getter/@Setter`（MyBatis-Plus 无此问题）

**推荐：** Lombok + MapStruct + BaseEntity + 多环境配置 + .editorconfig + 敏感配置外置

---

## 三、依赖可行性矩阵（**全部基于实测**）

| 依赖 | 实测状态 | 解锁的能力 | 解锁方式 |
|---|---|---|---|
| **JDK 21** | ✅ `C:\Program Files\Java\jdk-21` | Boot 3.5、虚拟线程、Records | build.bat 注入 `JAVA_HOME` |
| **Maven 3.9.12** | ✅ 但 **JVM=1.8** | 构建 | ⚠️ 需 build.bat 绕过 |
| **Node v22.20.0 + pnpm** | ✅ **可用（此前误判为无）** | C1-d Vue3 前端 | 无需操作 |
| **MySQL 8.2 @ 3309** | ✅ **RUNNING（此前误判为无）** | C3 真库、C6-b 全文索引 | 需你提供**账号密码** |
| **MySQL 5.7 @ 3306** | ✅ RUNNING | 兼容测试 | 同上 |
| **H2** | ✅ Maven 依赖即可 | dev/测试库 | 无需操作 |
| **Docker daemon** | ❌ **未运行**（CLI 29.8.0 已装） | C5-b MinIO、C6-c ES、C7-c Redis、C8-d MQ、C13 镜像、C14 Testcontainers | **启动 Docker Desktop** |
| **Redis** | ❌ 未安装 | C7-c 分布式缓存、分布式锁 | 装 Redis 或启 Docker |
| **Elasticsearch** | ❌ 未安装 | C6-c 高级搜索 | 启 Docker |
| **MinIO** | ❌ 未安装 | C5-b 对象存储 | 启 Docker |
| **消息队列** | ❌ 无 | C8-d 异步解耦 | 启 Docker |
| **外网 / 三方凭据** | ⚠️ 未知 | C4 OAuth2、C5-c 云 OSS、短信邮件 | 需你提供 |

**结论：** 在**不启动 Docker、不提供任何外部凭据**的前提下，**C1–C4、C6(a/b)、C7(a/b)、C8(a/b/c)、C9(a)、C10–C15 全部可做**，足以构建一个功能完整的生产级骨架。**Docker 只影响「分布式中间件」类增强能力，不影响主体。**

---

## 四、三档功能范围组合建议

### 🥉 档位一：最小可跑（MVP）

> 目标：最快看到能跑的系统，验证技术链路通畅

| 域 | 选择 |
|---|---|
| C1 | **a** 纯 API 无页面 |
| C2 | 统一响应体 + 分页 + CORS |
| C3 | MySQL 8.2@3309 或 H2 + MyBatis-Plus + 逻辑删除 + 自动填充 + 分页插件 |
| C4 | JWT + Security 6 + BCrypt（仅 `USER`/`ADMIN` 两级） |
| C5 | ❌ 不做 |
| C6 | **a** SQL LIKE |
| C7 | **a** Caffeine（仅 Token 黑名单） |
| C8 | ❌ 不做 |
| C9 | ❌ 不做 |
| C10 | Logback + Actuator health |
| C11 | ✅ 全套（必做） |
| C12 | ✅ SpringDoc |
| C13 | build.bat + run.bat + README + .gitignore + .editorconfig |
| C14 | JUnit5 + MockMvc 冒烟测试 |
| C15 | Lombok + BaseEntity + 多环境配置 |

**工作量：** ⭐⭐ | **接口数：** ~15 | **表数：** 4

---

### 🥈 档位二：标准完整（**推荐**）

> 目标：麻雀虽小五脏俱全，可作为真实项目起点与毕设/课设主体

在档位一基础上**追加**：

| 域 | 追加内容 | 理由 |
|---|---|---|
| C2 | + 接口版本管理 + 请求日志 + 幂等性 | 生产必需 |
| C3 | + **Flyway** 版本管理 + **乐观锁** + **MapStruct** VO 分离 | 防字段泄漏、防并发覆盖 |
| C4 | + **五级 RBAC** + **数据级权限** + 双 Token + 登出黑名单 | 对齐 `BUSINESS.md` SC-01~SC-08 |
| C5 | + **本地存储**（若 D1 需要图片）+ 类型/大小校验 + 静态资源映射 | 按需 |
| C6 | + **MySQL FULLTEXT + ngram** 中文全文检索 | 本机 MySQL 已就绪，性价比高 |
| C7 | + **Spring Cache 抽象** + 权限缓存 + 字典缓存 | 减库压力 |
| C8 | + **@Async 自定义线程池** + **虚拟线程** + **Spring Event** | JDK 21 独有收益 |
| C9 | + **@Scheduled**（若 D1 有逾期/超时场景） | 按需 |
| C10 | + **TraceId 全链路** + **操作审计日志（AOP）** | 排障与合规刚需 |
| C14 | + Mockito Service 单测 + H2 测试库 + AssertJ | 质量保障 |
| C15 | + MapStruct + `configuration-processor` | 效率 |

**工作量：** ⭐⭐⭐⭐ | **接口数：** ~30 | **表数：** 6–10（视 D1）

---

### 🥇 档位三：进阶（**需你先启 Docker Desktop**）

在档位二基础上追加：

| 域 | 追加内容 | 前置条件 |
|---|---|---|
| C1 | + **Vue3 + Vite + Element Plus** 完整后台前端 | Node ✅ 已就绪 |
| C5 | + **MinIO** 对象存储 | 🐳 需 Docker |
| C6 | + **Elasticsearch** 搜索 | 🐳 需 Docker |
| C7 | + **Redis** 分布式缓存 + 分布式锁 | 🐳 需 Docker |
| C8 | + **RabbitMQ** 异步解耦 | 🐳 需 Docker |
| C9 | + **XXL-JOB** 分布式调度 | 🐳 需 Docker |
| C10 | + **Prometheus + Grafana** 监控 | 🐳 需 Docker |
| C13 | + **Dockerfile 实测** + docker-compose 一键起全栈 | 🐳 需 Docker |
| C14 | + **Testcontainers** 真库集成测试 | 🐳 需 Docker |

**工作量：** ⭐⭐⭐⭐⭐ | **强依赖：** Docker daemon 运行中

---

## 五、按 D1 候选域的能力增量（**D1 未定，四域全列**）

> 实查确认 `CLARIFICATION.md` 第五节与 `BUSINESS.md` 第十节 **D1 仍为「待填」**。故按四个候选域分别列出所需能力增量，你选定后直接对号入座。

| 能力 | **A 图书管理** | **B 电商订单** | **C 内容社区** | **D 员工考勤** |
|---|:---:|:---:|:---:|:---:|
| C1 页面 | 可选 | 可选 | **建议**（有公开浏览页） | 可选 |
| C5 文件上传 | 🟡 图书封面 | 🟡 商品图片（**刚需**） | 🟡 文章配图 / 头像 | 🟡 员工头像 |
| C6 搜索 | 🔴 **核心**（书名/作者/ISBN） | 🔴 **核心**（商品搜索） | 🔴 **核心**（文章全文） | 🟡 员工检索 |
| C6-b MySQL 全文索引 | ✅ 适用 | ✅ 适用 | ✅ **最适用** | 🟡 |
| C7 缓存 | 🟡 热门图书 | 🔴 **刚需**（商品详情热点） | 🟡 文章详情 | 🟢 |
| C8 异步/事件 | 🟢 | 🔴 **刚需**（下单后扣库存/发通知） | 🟡 评论通知 | 🟡 审批通知 |
| C8-b 虚拟线程 | 🟢 | 🔴 **收益最大**（高并发下单） | 🟡 | 🟢 |
| C9 定时任务 | 🔴 **刚需**（逾期扫描） | 🔴 **刚需**（超时取消订单） | 🟢 | 🔴 **刚需**（考勤月报） |
| C3 乐观锁 | 🟡 可借量扣减 | 🔴 **刚需**（防超卖） | 🟡 点赞计数 | 🟢 |
| C2 幂等性 | 🟡 借书重复提交 | 🔴 **刚需**（防重复下单） | 🟡 点赞幂等 | 🟡 打卡重复 |
| 树形结构 | ❌ | 🟡 分类树 | 🔴 **评论树** | 🔴 **部门树** |
| 状态机 | 🟡 借阅状态 | 🔴 **订单状态机** | 🟡 草稿/发布 | 🔴 **审批流** |
| BigDecimal 金额 | ❌ | 🔴 **刚需** | ❌ | ❌ |
| 实体数 | 3 | 6 | 5 | 5 |
| **推荐档位** | **档位二** | **档位二/三** | **档位二** | **档位二** |

**观察：** 四个候选域都**不需要档位三**即可完整实现。档位三的价值主要在「练分布式中间件」，而非业务必需。**B 电商订单**是对能力要求最高的（乐观锁 + 幂等 + 状态机 + 事务 + 虚拟线程全都用上），也是最能练工程的。

---

## 六、明确不建议做的（过度设计清单）

| 不做 | 原因 |
|---|---|
| **Springfox / Swagger 2** | ❌ **不支持 Boot 3，启动即崩**，2020 年后停更 |
| **分库分表（ShardingSphere）** | 数据量级差 3–4 个数量级 |
| **读写分离 / 多数据源** | 单库项目纯属负担 |
| **微服务拆分（Nacos/Gateway/Feign）** | 单体未扎实前拆分是灾难 |
| **HATEOAS** | 国内几乎无实践，徒增复杂度 |
| **ABAC 权限模型** | RBAC 足够，ABAC 难调试 |
| **数据库存文件 BLOB** | 撑大库、拖慢备份、无法 CDN |
| **断点续传 / 分片上传** | 复杂度陡增，非核心 |
| **多租户** | 非诉求，侵入所有 SQL |
| **国际化 i18n** | 非诉求 |
| **分布式事务（Seata）** | 单体单库用本地事务即可 |
| **HashMap 手撸缓存** | **必然内存泄漏**（无淘汰策略） |
| **JDK 8 + Boot 2.7** | Boot 2.7 **已 EOL**，且放弃虚拟线程等 JDK 21 收益 |
| **Vue2 + Element UI** | Vue2 **已 EOL** |
| **Quartz（无集群需求时）** | 需建 11 张表，`@Scheduled` 足够 |

---

## 七、风险与高频坑清单（**均为真实可复现的坑**）

| # | 坑 | 触发条件 | 后果 | 规避 |
|---|---|---|---|---|
| 1 | **`JAVA_HOME` 指向 JDK 8** | 直接敲 `mvn` | 构建失败 `invalid target release: 21` | build.bat 注入 JDK 21 |
| 2 | **Maven encoding=GBK** | 源码含中文 | 编译/运行/接口返回中文乱码 | pom 三处 UTF-8 + .editorconfig |
| 3 | **Springfox 用在 Boot 3** | 抄老教程 | 启动 NPE 崩溃 | 只用 SpringDoc / Knife4j-jakarta |
| 4 | **MyBatis-Plus 用错 starter** | 用 `mybatis-plus-boot-starter` | 启动失败 / 自动配置不生效 | 用 **`mybatis-plus-spring-boot3-starter`** |
| 5 | **Lombok 版本过旧 + JDK 21** | Lombok < 1.18.30 | 编译报 `JCImport does not have member field qualid` | 升 1.18.30+ |
| 6 | **分页插件未注册** | 忘配 `PaginationInnerInterceptor` | `Page` **静默失效**，返回全表 | 显式配置 `MybatisPlusInterceptor` |
| 7 | **multipart 默认 1MB** | 上传 >1MB 文件 | `MaxUploadSizeExceededException` | 配 `max-file-size` / `max-request-size` |
| 8 | **Actuator 暴露 `*`** | 生产配 `include=*` | `/env` 泄漏密码、`/heapdump` 泄漏内存 | 生产只留 `health` |
| 9 | **`@Async` 默认线程池** | 高并发异步任务 | 无限建线程 → **OOM** | 自定义 `ThreadPoolTaskExecutor` |
| 10 | **`@Async`/`@Cacheable` 同类内部调用** | `this.method()` | 注解**完全失效**（AOP 代理机制） | 跨 Bean 调用或注入自身代理 |
| 11 | **Spring Event 无事务绑定** | 事务回滚 | 事件已发出，数据不一致 | `@TransactionalEventListener(AFTER_COMMIT)` |
| 12 | **MySQL 连接串缺 `serverTimezone`** | 连 MySQL 8 | 时间差 8 小时 / 启动报错 | 加 `serverTimezone=Asia/Shanghai` |
| 13 | **金额用 `double`** | 电商/支付场景 | 精度丢失，对账不平 | `BigDecimal` + `DECIMAL` 列 |
| 14 | **MySQL 全文索引搜中文无效** | 未加 ngram | 建了索引也搜不到 | `WITH PARSER ngram` |
| 15 | **`LIKE '%kw%'` 左模糊** | 数据量上万 | 索引失效，全表扫描 | 右模糊 / FULLTEXT / ES |
| 16 | **实体直接当响应体** | 偷懒不写 VO | **泄漏 `password`、`deleted`** | Entity/DTO/VO 分离 + MapStruct |
| 17 | **只校验文件扩展名** | 上传功能 | 改名绕过 → 上传 `.jsp` **RCE** | 校验魔数 + 重命名 + 禁执行权限 |
| 18 | **401/403 混用** | 鉴权设计 | 前端无法判断跳登录还是提示无权限 | 严格区分语义 |
| 19 | **JWT 无黑名单** | 实现登出 | 「登出」后 Token **仍有效** | Caffeine 黑名单 TTL |
| 20 | **三类校验异常只捕一类** | 全局异常处理 | `@RequestParam` 校验失败返回 **500** | 分别处理三种异常 |
| 21 | **兜底 500 返回堆栈** | 全局异常处理 | 信息泄漏 | 响应友好提示 + 日志记全栈 |
| 22 | **测试连生产库** | `@SpringBootTest` 未配 Profile | 跑一次测试污染一次数据 | 测试 Profile 用 H2 |
| 23 | **分页 `size` 无上限** | 前端传 `size=999999` | 拉全表拖垮服务 | 强制上限 100 |
| 24 | **端口冲突** | 用 3306/3309 | 启动失败 | 应用用 **8080**（实测空闲） |
| 25 | **Docker daemon 未启** | 用 compose/Testcontainers | 命令失败 | 先启 Docker Desktop |

---

## 八、待确认事项（**勾选式，可直接回复编号**）

| # | 事项 | 选项 | 阻塞 |
|---|---|---|---|
| **Q1** | **D1 业务域**（仍未定） | A 图书 / B 电商 / C 社区 / D 考勤 / 自定义 | 🔴 阻塞步骤 4 起 |
| **Q2** | **功能档位** | 档位一 MVP / **档位二 标准完整（推荐）** / 档位三 进阶 | 🔴 阻塞范围 |
| **Q3** | **D4 前端形态** | C1-a 纯 API / C1-b Thymeleaf / **C1-d Vue3（Node 已就绪）** | 🟡 |
| **Q4** | **数据库** | **MySQL 8.2@3309（推荐，已运行）** / MySQL 5.7@3306 / H2 | 🟡 选 MySQL 需你给**账号密码** |
| **Q5** | **是否启动 Docker Desktop** | 启动 → 解锁档位三 / 不启动 → 档位二封顶 | 🟢 |
| **Q6** | **C5 文件上传是否需要** | 需要（本地存储）/ 不需要 | 🟢 |
| **Q7** | **C9 定时任务是否需要** | 视 D1，A/B/D 建议要 | 🟢 |
| **Q8** | **角色精简** | 五级 RBAC / 精简为 USER+ADMIN 两级 | 🟢 |

**最简回复方式：** 例如「**A + 档位二 + C1-a + MySQL8.2（root/密码xxx）+ 不启 Docker + 要文件上传 + 要定时任务 + 五级角色**」，或直接「**A，全部按推荐**」。

---

## 九、本步骤结论

1. **实查推翻三项环境误判**，其中两项**扩大了可行范围**（MySQL 现成、Node 现成），一项**收窄了范围**（Docker daemon 未运行 → 所有容器化中间件当前不可用）
2. **梳理出 15 个能力域、60+ 个候选方案**，每项均标注本机可行性、工作量、推荐度与真实坑点
3. **给出三档功能范围组合**，档位二为推荐；**四个 D1 候选域均无需档位三即可完整实现**
4. **识别 25 个高频真实坑**，其中 4 个为 Boot 3 迁移特有（Springfox、MP starter 坐标、Lombok 版本、Jakarta 命名空间），2 个为本机环境特有（JAVA_HOME=8、encoding=GBK）
5. **明确 15 项过度设计不做清单**，防范围蔓延

**下一步（步骤 4）依赖 Q1 与 Q2 的答复。** 若你未指定，我将按 **档位二 + D1 待定** 继续推进通用部分（数据库设计规范、接口契约规范），不阻塞。
