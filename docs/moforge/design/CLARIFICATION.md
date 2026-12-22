# Java Web 项目 — 需求澄清框架

> 生成时间：2026-10-09 21:27（实测环境后落定）
> 用途：在动手写代码前，明确讨论的**维度**与**边界**，确保「先澄清、再定方案、后实现」。
> 状态：**待用户拍板 D1–D6**；D7–D9 已按行业通行做法给出默认值。

---

## 一、环境事实基线（全部实测，非推测）

| 项 | 实测值 | 对方案的影响 |
|---|---|---|
| PATH 中的 `java` | JDK **21.0.9 LTS** | 命令行可直接跑 21 |
| `JAVA_HOME` | `C:\Program Files\Java\jdk1.8.0_281` | ⚠️ **指向 JDK 8** |
| 已安装 JDK | **jdk-11 / jdk-17 / jdk-21 / jdk1.8.0_281**（+ jre1.8.0_471 / latest） | ✅ 17 与 21 **无需安装** |
| Maven | 3.9.12，`E:\tools\apache-maven-3.9.12`，**实际 JVM = 1.8.0_281** | ⚠️ 构建默认走 JDK 8 |
| Gradle | 8.14.2，**Launcher JVM = 1.8.0_281** | ⚠️ 同上 |
| Maven platform encoding | **GBK** | ⚠️ 中文乱码风险，必须显式配 UTF-8 |
| MySQL CLI | 未安装 / 不在 PATH | 需替代方案（H2 或 Docker） |
| Docker | 29.8.0 ✅ | 可一键起 MySQL 8 |
| Node.js | env_check 未检出 | 若做 Vue 前端需先装 Node |
| 硬件 | 24 核 / 31GB（8GB free）/ 磁盘余 ~123GB | 充裕 |
| 沙箱 | 0 个用户文件，3 个空目录 | 全新开始 |

### 核心矛盾（必须先解决，否则后续选型全部失效）

> `java` 命令是 21，但 `JAVA_HOME` 是 8，而 **Maven / Gradle 只认 `JAVA_HOME`**。
> 后果：当前状态下直接 `mvn package` 构建 Spring Boot 3.x **会立即失败**（Boot 3 要求 JDK 17+）。

**三种解法（择一）：**

| 方案 | 做法 | 优点 | 缺点 |
|---|---|---|---|
| **A. 项目内 build 脚本（推荐）** | 项目根附 `build.bat`，脚本内临时 `set "JAVA_HOME=C:\Program Files\Java\jdk-21"` 再调 mvn | 不动系统环境变量；不影响你其他 JDK 8 老项目 | 必须用该脚本构建，直接敲 `mvn` 仍走 8 |
| **B. 改全局 JAVA_HOME** | 你手动把系统 `JAVA_HOME` 改成 jdk-21 | 一劳永逸，`mvn` 直接可用 | 可能打断依赖 JDK 8 的存量项目 |
| **C. 用 JDK 8 + Boot 2.7.18** | 迁就现状 | 零改动，当前 `mvn` 立即可构建 | Boot 2.7 **已停止维护**，生态与新依赖逐步不兼容 |

> 附注：`mvnw`（Maven Wrapper）同样读 `JAVA_HOME`，**不能**绕过此问题；方案 A 的脚本才是可靠解。

---

## 二、澄清维度（9 项）

标记说明：🔴 = 必须用户拍板　🟡 = 用户倾向 + 我可建议　🟢 = 我已定默认，不占用户决策带宽

### 🔴 D1 业务域（最高优先级，决定其余一切）

**待澄清：** 系统做什么？核心业务实体有哪些？主要功能动作是什么？

**为什么必须你定：** 实体与功能直接决定数据库表结构、API 列表、权限模型、甚至是否需要事务与并发控制。这一项含糊，后续所有代码都是返工候选。

**候选方向：**

| 类型 | 典型实体 | 复杂度 | 适用场景 |
|---|---|---|---|
| 通用脚手架 | User / Role / Permission | 低 | 先跑通框架，业务后补 |
| 管理系统 | 图书+读者+借阅 / 员工+部门+考勤 / 商品+库存+出入库 | 中 | 后台 CRUD 为主 |
| 电商订单 | 商品 / 购物车 / 订单 / 支付 | 高 | 涉及事务、状态机、库存扣减并发 |
| 内容社区 | 文章 / 评论 / 点赞 / 关注 | 中高 | 涉及树形结构、计数缓存 |
| 纯 API 服务 | 视上游系统而定 | 视情况 | 无页面，重接口契约 |
| 毕设课设 | 视题目 | 中 | 重结构规范与可讲解性 |

**建议表述格式：** `〈系统名〉：〈实体1/实体2/实体3〉，支持〈功能动作列表〉`
例：`图书管理系统：图书/读者/借阅记录，支持图书增删改查、读者注册、借书还书、逾期统计`

---

### 🔴 D2 JDK 与 Spring Boot 版本

**待澄清：** 选 JDK 21 / 17 / 8？接受上面 A / B / C 哪种矛盾解法？

**默认建议：** **JDK 21 + Spring Boot 3.5.x + 解法 A**
理由：17 与 21 本机已装（实测确认），21 是当前 LTS 且支持虚拟线程；解法 A 零侵入，不破坏你的 JDK 8 存量项目。

**版本对应关系（避免踩坑）：**

| JDK | 可用 Spring Boot | 说明 |
|---|---|---|
| 8 | 2.x（≤2.7.18） | 2.7 已 EOL |
| 11 | 2.x / 3.x（3.x 最低要求 17，**11 不可用 Boot 3**） | 常见误解点 |
| 17 | 3.x | Boot 3 最低门槛 |
| 21 | 3.2+ | 可用虚拟线程 |

---

### 🔴 D3 项目落地路径（涉及授权边界）

**待澄清：** 生成到哪里？

**边界事实：** 当前工作目录是 TS 工具 `ai-coding-tool-ts/workspace` 的**沙箱**，我只能自由读写其内部；跨出沙箱写文件需要你**明确授权**。而 `G:\1_java\` 才是你 Java 项目的语义根目录。

| 选项 | 授权 | 路径语义 |
|---|---|---|
| 沙箱 `workspace/javaweb-demo/` | 无需授权 | ⚠️ 混在 TS 工具沙箱里，不合理 |
| `G:\1_java\` 下新建 | **需授权** | ✅ 最合理 |
| `G:\1_java\back\0_study\` 下 | **需授权** | ✅ 与学习项目同级 |

**默认建议：** 沙箱内 `javaweb-demo/` 先行搭建并跑通，**验收后**由你授权迁至 `G:\1_java\`。这样不阻塞进度，也不越权。

---

### 🔴 D4 前端形态

**待澄清：** 要页面吗？前后端分离还是服务端渲染？

| 选项 | 交付物 | 额外依赖 | 适用 |
|---|---|---|---|
| 纯 REST API | JSON 接口 + SpringDoc(Swagger) | 无 | 前端另做 / 联调 |
| Thymeleaf 服务端渲染 | 单工程含页面 | 无 | 一个项目搞定，部署简单 |
| Vue 前后端分离 | 后端 API + 独立 Vue 工程 | **需装 Node.js**（实测未检出） | 现代主流 |

**默认建议：** **纯 REST API + SpringDoc**。零额外依赖、开箱可验证、后续接任意前端。若你要 Vue，需先解决 Node 环境。

---

### 🔴 D5 数据库与 ORM

**待澄清：** 用哪个库？MySQL 还是先 H2？ORM 用 MyBatis-Plus 还是 JPA？

**边界事实：** 本机**无 MySQL CLI**（实测），但有 **Docker 29.8.0**。

| 数据库方案 | 依赖 | 启动速度 | 数据持久 |
|---|---|---|---|
| **H2 内存库** | 无 | 秒级 | ❌ 重启即丢 |
| **Docker MySQL 8** | Docker（✅ 已有） | 首次拉镜像较慢 | ✅ |
| 你已有的 MySQL 实例 | 需你提供连接信息 | — | ✅ |

| ORM | 特点 | 适用 |
|---|---|---|
| **MyBatis-Plus** | SQL 可控，国内主流，CRUD 免写 | 复杂查询、国内团队协作 |
| **Spring Data JPA** | 少写 SQL，实体驱动，自动建表 | 快速开发、领域模型清晰 |

**默认建议：** **H2 先行（Profile: dev）+ MyBatis-Plus**，同时附 `docker-compose.yml` 与 MySQL Profile，`application-prod.yml` 一切即走生产。这样**开箱零依赖能跑通，又能平滑切 MySQL**。

---

### 🟡 D6 工程规模

**待澄清：** 单模块快速起步，还是多模块企业级？

| 选项 | 结构 | 适用 |
|---|---|---|
| 单模块标准分层 | `controller / service / mapper / entity / dto / config / common` | 快速起步、中小项目、毕设 |
| 单模块 + 功能完整 | 上述 + 认证鉴权 + 日志 + 异常 + 文档 + 测试 | **推荐**：麻雀虽小五脏俱全 |
| 多模块 Maven | `common / api / service / dao` 拆分 | 大型项目、多人协作 |

**默认建议：** **单模块 + 功能完整**。多模块在业务未定型时属过度设计，后期拆分成本远低于前期合并成本。

---

### 🟢 D7 认证鉴权（我已定默认）

**默认：JWT + Spring Security 6**，含登录/登出、密码 BCrypt 加密、接口级权限注解、无状态会话。
备选：Sa-Token（更轻量，国内上手快）。若 D1 是纯演示脚手架，可降级为「仅预留结构，不启用拦截」。

### 🟢 D8 工程规范（我已定，无需讨论）

以下按行业通行做法直接落地：

- **UTF-8 强制**：`project.build.sourceEncoding=UTF-8`、`maven.compiler.encoding=UTF-8`，源文件统一 UTF-8，`.editorconfig` 固化 —— **直接治本机 GBK 乱码问题**
- **Lombok** 精简样板代码
- **统一响应体** `Result<T>{code, message, data, timestamp}`
- **全局异常处理** `@RestControllerAdvice` + 业务异常码枚举
- **SpringDoc OpenAPI 3** 自动生成 Swagger UI
- **参数校验** `spring-boot-starter-validation` + 分组校验
- **DTO / VO / Entity 分离**，禁止实体直接出参
- **分页** 统一分页请求与响应封装
- **日志** Logback + 按天滚动 + TraceId（MDC）
- **配置分环境** `application-{dev,test,prod}.yml`，敏感信息走环境变量

### 🟢 D9 测试与交付（我已定，无需讨论）

- 单元测试 JUnit 5 + Mockito（Service 层）
- 集成测试 `@SpringBootTest` + MockMvc（Controller 层）
- `Dockerfile`（多阶段构建）+ `docker-compose.yml`
- `build.bat` / `run.bat`（**内置方案 A 的 JAVA_HOME 临时注入**）
- `README.md`：环境要求、启动步骤、接口清单、目录说明
- `.gitignore`、`schema.sql` / `data.sql` 初始化脚本

---

## 三、决策依赖关系（澄清顺序不可颠倒）

```
D1 业务域  ──┬──> D5 表结构与 ORM 选型
             ├──> D7 权限模型（是否需要角色/数据权限）
             └──> D6 是否需要多模块拆分
D2 版本路线 ─────> 决定能否用 Boot 3 / Security 6 / 虚拟线程
D3 落地路径 ─────> 决定我是否需要跨沙箱授权（阻塞写文件）
D4 前端形态 ─────> 决定是否需装 Node.js（实测未检出）
D5 数据库   ─────> 决定 docker-compose 与 Profile 配置
D6 工程规模 ─────> 决定包结构与 pom 组织
```

**关键阻塞点：**
1. **D2 未定 → 构建必失败**（`JAVA_HOME` 指向 8，Boot 3 起不来）
2. **D3 未定 → 我只能写在沙箱内**（跨目录需授权）
3. **D1 未定 → 实体/API 无从设计**（只能给通用脚手架）

---

## 四、默认方案汇总（若你只回「就用默认」，我将按此实现）

| 维度 | 默认决策 |
|---|---|
| D1 业务域 | **通用脚手架**：User + Role，登录鉴权，含一个完整 CRUD 示例模块（如 Article 或 Item），便于你后续替换成真实业务 |
| D2 版本 | **JDK 21 + Spring Boot 3.5.x**，采用**解法 A**（`build.bat` 内临时注入 `JAVA_HOME=C:\Program Files\Java\jdk-21`，不改全局） |
| D3 路径 | 先在沙箱 `workspace/javaweb-demo/` 搭建跑通，验收后按你授权迁至 `G:\1_java\` |
| D4 前端 | **纯 REST API + SpringDoc Swagger UI**，不做页面、不引入 Node |
| D5 数据库 | **H2（dev Profile，零依赖开箱跑）+ MyBatis-Plus**；同时提供 `docker-compose.yml` 与 MySQL（prod Profile） |
| D6 规模 | **单模块 + 功能完整**（controller/service/mapper/entity/dto/config/common 分层） |
| D7 鉴权 | **JWT + Spring Security 6**，BCrypt 密码，接口级权限 |
| D8 规范 | 见上文清单，**UTF-8 强制**（治 GBK 乱码） |
| D9 交付 | JUnit5+Mockito 单测、MockMvc 集成测试、Dockerfile、build/run 脚本、README、SQL 初始化 |

**验收标准（默认方案的「完成」定义）：**
1. `build.bat` 一次构建成功（BUILD SUCCESS）
2. `run.bat` 启动成功，端口可访问
3. Swagger UI 可打开，接口可在线调试
4. 登录接口返回 JWT，携带 Token 可访问受保护接口
5. CRUD 示例模块全链路走通（含分页、校验、异常返回统一格式）
6. 单元测试与集成测试全绿

---

## 五、澄清结论记录区（待填）

> 用户确认后将结论回填至此，作为后续实现的唯一依据。

| 维度 | 用户决策 | 与默认是否一致 |
|---|---|---|
| D1 | _待填_ | |
| D2 | _待填_ | |
| D3 | _待填_ | |
| D4 | _待填_ | |
| D5 | _待填_ | |
| D6 | _待填_ | |
| D7 | _待填_ | |

---

## 六、已识别风险

| 风险 | 等级 | 缓解措施 |
|---|---|---|
| `JAVA_HOME`=8 导致 Boot 3 构建失败 | 🔴 高 | 解法 A：`build.bat` 注入 JDK 21；构建前校验 `java -version` |
| Maven platform encoding=GBK 导致源码中文乱码 | 🟡 中 | pom 强制 UTF-8 + `.editorconfig` + 源文件 UTF-8 写入 |
| 无 MySQL 导致数据库层无法验证 | 🟡 中 | H2 dev Profile 兜底，Docker MySQL 作为 prod 方案 |
| 未检出 Node.js，Vue 前端无法构建 | 🟡 中 | 默认不做前端；若需 Vue，先解决 Node 环境 |
| 沙箱路径语义不当，项目混入 TS 工具目录 | 🟢 低 | 先在沙箱跑通，验收后授权迁移至 `G:\1_java\` |
| Boot 2.7 已 EOL（若选 D2-C） | 🟢 低 | 优先推荐 Boot 3.5.x |
