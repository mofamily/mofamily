# 技术设计基线 · 技术栈 / 目录结构 / 数据库映射 / 接口清单

> 步骤 8 产出 | 依据：`EXECUTION_PLAN.md`（执行基线）、`PLAN_SUMMARY.md`（冲突裁定）、`REQUIREMENTS.md`（需求基线）
> 定位：编码阶段的**直接输入**。写代码前先查本文档：包放哪里、表对应哪个模块、接口签名长什么样。

---

## 一、技术栈（确认稿）

### 1.1 运行时

| 项 | 版本 | 说明 |
|---|---|---|
| JDK | **21**（LTS） | 本机 `C:\Program Files\Java\jdk-21`；`build.bat` 注入 `JAVA_HOME`，不改全局 |
| Spring Boot | **3.5.x**（以中央仓库最新 3.5 补丁版为准） | Jakarta 命名空间 |
| Spring Security | 6.x（Boot 管理版本） | 无状态会话 |
| MyBatis-Plus | **3.5.5+**，坐标 `mybatis-plus-spring-boot3-starter` | 🚨 禁用 `mybatis-plus-boot-starter`（Boot2 坐标） |
| JWT | **jjwt 0.12.x**（api/impl/jackson 三件套） | HS256 |
| 缓存 | Caffeine（Boot 管理版本） | Token 黑名单 + Spring Cache |
| 接口文档 | **SpringDoc 2.x** `springdoc-openapi-starter-webmvc-ui` | 🚨 禁用 Springfox |
| 数据库(dev/test) | **H2** `MODE=MySQL` | 零依赖验收 |
| 数据库(local) | MySQL 8.2 @ localhost:3309，驱动 `mysql-connector-j` | 连接串带 `serverTimezone=Asia/Shanghai&characterEncoding=utf8` |
| 连接池 | HikariCP（Boot 默认） | |
| 工具 | Lombok **≥1.18.30**、MapStruct **1.5.x** + lombok-mapstruct-binding | 注解处理器顺序：Lombok → binding → MapStruct |
| 测试 | JUnit 5、Mockito、AssertJ、MockMvc | H2 测试库 |
| 构建 | Maven 3.9.x + `build.bat` | 项目根附脚本 |

### 1.2 不引入清单（编码时相互提醒）

Flyway（脚本直管）、Redis 客户端、MQ、ES、MinIO、Springfox、Druid、Quartz、ShardingSphere、spring-session。

---

## 二、目录结构（确认稿）

```
ai-health-checkup/
├── pom.xml
├── build.bat                          # set "JAVA_HOME=C:\Program Files\Java\jdk-21" && mvn clean package -DskipTests=false
├── run.bat                            # 注入 JAVA_HOME 后 java -jar target/*.jar --spring.profiles.active=dev
├── README.md
├── .editorconfig                      # charset=utf-8（治 GBK）
├── .gitignore
├── Dockerfile                         # 多阶段，标注「未实测（daemon 未运行）」
├── doc/
│   └── sql/
│       ├── 01_schema.sql              # 18 张表（H2 MODE=MySQL 兼容语法）
│       └── 02_init_data.sql           # 种子：角色/超管/演示账号/机构/套餐/排班
├── src/main/java/com/medcheck/
│   ├── HealthCheckupApplication.java
│   ├── common/
│   │   ├── result/                    # Result<T>、PageQuery、PageResult
│   │   ├── exception/                 # ErrorCode 枚举、BusinessException、GlobalExceptionHandler
│   │   ├── security/                  # JwtService、JwtAuthFilter、SecurityConfig、LoginUser、黑名单
│   │   ├── base/                      # BaseEntity(id/createdAt/updatedAt/createdBy/deleted)、MetaObjectHandler
│   │   ├── config/                    # MybatisPlusConfig(分页/乐观锁)、CacheConfig、AsyncConfig、CorsConfig、SpringDocConfig、TraceIdFilter
│   │   └── util/                      # SensitiveUtil(脱敏) 等
│   ├── modules/
│   │   ├── system/                    # SysUser/SysRole/SysUserRole/SysOrg + BizNote（SC-08 模板）
│   │   │   ├── entity/ dto/ mapper/ service/ controller/ convert/
│   │   ├── appointment/               # CheckupPackage/ScheduleSlot/Appointment
│   │   ├── examination/               # ExaminationRecord/ExamItemResult
│   │   ├── report/                    # CheckupReport
│   │   ├── archive/                   # HealthArchive/HealthIndicatorHistory
│   │   └── followup/                  # FollowupTask/FollowupRecord
│   ├── ai/
│   │   ├── client/                    # AiClient 接口、MockAiClient、(预留)HttpAiClient
│   │   ├── service/                   # InterpretationService(异步)、ConversationService
│   │   ├── entity/ mapper/ dto/       # AiInterpretation/AiConversation/AiMessage
│   │   └── controller/
│   └── job/
│       ├── FollowupScanJob.java       # @Scheduled 随访到期扫描
│       └── AppointmentTimeoutJob.java # 超时未到检扫描
├── src/main/resources/
│   ├── application.yml                # 公共 + 默认 dev
│   ├── application-dev.yml            # H2 内存、Swagger 开
│   ├── application-local.yml          # MySQL 8.2@3309，${DB_*} 环境变量
│   ├── application-prod.yml           # 全量环境变量、Swagger 关、Actuator 仅 health
│   ├── logback-spring.xml             # 按天滚动 + %X{traceId}
│   └── mapper/*.xml                   # 仅复杂 SQL 用，简单 CRUD 走 MP 内建
└── src/test/java/com/medcheck/        # 单测 + MockMvc 集成测试 + E2E 链路测试
```

**模块内分层约定**（每个 `modules/*` 一致）：`entity`（继承 BaseEntity）/ `dto`（请求与响应分写，如 `XxxCreateRequest`、`XxxVO`）/ `mapper` / `service` + `service/impl` / `controller`（路径 `/api/v1/**`）/ `convert`（MapStruct）。Controller 不写业务，Service 不碰 HTTP。

---

## 三、数据库设计映射（18 张表 → 实体 → 模块）

> 公共字段（全表）：`id BIGINT PK`、`created_at`、`updated_at`、`created_by BIGINT`、`deleted TINYINT DEFAULT 0`。下表只列业务字段。

| # | 表 | 实体 | 模块 | 关键业务字段 / 关键约束 |
|---|---|---|---|---|
| 1 | `sys_user` | SysUser | system | username(UK)、password(BCrypt)、nickname、email(UK)、status、user_type(业务角色:医生/护士/客服/无) |
| 2 | `sys_role` | SysRole | system | code(UK: USER/MODERATOR/ADMIN/SUPER_ADMIN)、name |
| 3 | `sys_user_role` | SysUserRole | system | user_id+role_id(UK) |
| 4 | `sys_org` | SysOrg | system | name、address、status |
| 5 | `biz_note` | BizNote | system | title、content —— SC-08 数据权限模板 |
| 6 | `checkup_package` | CheckupPackage | appointment | name、price **DECIMAL**、target_audience、items JSON、status |
| 7 | `schedule_slot` | ScheduleSlot | appointment | org_id、slot_date、slot_time、capacity、booked、**version(乐观锁)**、UK(org, date, time) |
| 8 | `appointment` | Appointment | appointment | user_id、package_id、slot_id、org_id、status(待确认/已确认/已到检/已完成/已取消)、UK(user, slot) 防重复下单 |
| 9 | `examination_record` | ExaminationRecord | examination | appointment_id(UK)、org_id、user_id、status(进行中/已总检) |
| 10 | `exam_item_result` | ExamItemResult | examination | record_id、dept_name、item_name、value、ref_range、is_abnormal |
| 11 | `checkup_report` | CheckupReport | report | record_id(UK→幂等)、report_no、summary、abnormal_summary |
| 12 | `ai_interpretation` | AiInterpretation | ai | report_id、status(PENDING/SUCCESS/FAILED)、content、fallback_flag |
| 13 | `ai_conversation` | AiConversation | ai | user_id、title |
| 14 | `ai_message` | AiMessage | ai | conversation_id、role(user/assistant)、content |
| 15 | `health_archive` | HealthArchive | archive | user_id(UK)、gender、birth_date、height、weight、history |
| 16 | `health_indicator_history` | HealthIndicatorHistory | archive | archive_id、indicator_code、indicator_name、value DECIMAL、unit、checkup_date —— IDX(archive, code, date) 趋势查询 |
| 17 | `followup_task` | FollowupTask | followup | report_id、type(复查/随访)、due_date、status(待执行/已执行/已过期) |
| 18 | `followup_record` | FollowupRecord | followup | task_id、executor_id、result、next_due_date |

**关键规则**：金额一律 `DECIMAL`+`BigDecimal`；超卖防护 = `schedule_slot.version` 乐观锁 + `UPDATE ... WHERE version=?`，失败即业务异常「该时段已约满」；取消预约释放余量需事务内扣减 `booked`。

---

## 四、接口清单（~42 个，无页面 → Swagger 即演示入口）

> 统一前缀 `/api/v1`；统一响应 `Result<T>`；🔓 公开 / 🔑 登录即可 / 🛡️ 需指定角色。

### 4.1 认证（4）
| 方法 路径 | 权限 | 说明 |
|---|---|---|
| `POST /auth/register` | 🔓 | 注册，自动绑定 USER |
| `POST /auth/login` | 🔓 | 登录，返回双 Token |
| `POST /auth/refresh` | 🔑 | 刷新 accessToken |
| `POST /auth/logout` | 🔑 | 登出，Token 入黑名单 |

### 4.2 用户与角色（8）
| 方法 路径 | 权限 | 说明 |
|---|---|---|
| `GET /users` | 🛡️ ADMIN+ | 分页搜索（size≤100） |
| `GET /users/{id}` | 🛡️ ADMIN+ | 详情 |
| `POST /users` | 🛡️ ADMIN+ | 创建（可指定角色） |
| `PUT /users/{id}` | 🛡️ ADMIN+ | 修改 |
| `DELETE /users/{id}` | 🛡️ ADMIN+ | 逻辑删除（防自锁） |
| `PATCH /users/{id}/password` | 🛡️ ADMIN+ | 重置密码 |
| `PATCH /users/{id}/status` | 🛡️ ADMIN+ | 启停用（防自锁） |
| `PUT /users/{id}/roles` | 🛡️ SUPER_ADMIN | 分配角色（禁撤自己超管） |

### 4.3 当前用户与角色查询（2）
| `GET /users/me` | 🔑 | 本人资料 |
| `GET /roles` | 🛡️ ADMIN+ | 角色列表 |

### 4.4 业务模板（5）
`GET/POST /notes`、`GET/PUT/DELETE /notes/{id}` —— 🔑 登录；写操作含归属校验（USER 仅本人，MODERATOR+ 全部）。

### 4.5 预约（6）
| `GET /packages` | 🔓 | 套餐列表 |
| `GET /packages/{id}` | 🔓 | 套餐详情 |
| `GET /schedule/slots` | 🔓 | 排班余量（按日期范围） |
| `POST /appointments` | 🔑 | 创建预约（防超卖、防重复） |
| `GET /appointments` | 🔑 | 我的预约列表 |
| `PATCH /appointments/{id}/status` | 🛡️ 护士+ | 确认/到检/完成/取消 |

### 4.6 体检流程（4）
| `POST /examinations` | 🛡️ 护士+ | 到检登记（生成记录） |
| `GET /examinations/{id}` | 🛡️ 医护 | 记录详情（含单项） |
| `POST /examinations/{id}/items` | 🛡️ 医生 | 录入单项结果（自动标记异常） |
| `POST /examinations/{id}/conclusion` | 🛡️ 医生 | 总检结论 |

### 4.7 报告（2）
| `POST /reports` | 🛡️ 医生 | 由体检记录生成报告（幂等） |
| `GET /reports/{id}` | 🔑 | 报告详情（本人或医护） |

### 4.8 档案（3）
| `GET /archives/me` | 🔑 | 本人档案（无则自动建档） |
| `GET /archives/me/indicators/trend` | 🔑 | 指标趋势（按 code，日期升序） |
| `PUT /archives/me` | 🔑 | 更新基础信息 |

### 4.9 随访（4）
| `GET /followup-tasks` | 🛡️ 医护 | 任务列表（按状态过滤） |
| `GET /followup-tasks/{id}` | 🛡️ 医护 | 任务详情 |
| `POST /followup-tasks/{id}/records` | 🛡️ 医护 | 回填随访记录（任务置已执行） |
| `GET /followup-tasks/me` | 🔑 | 本人的提醒列表 |

### 4.10 AI（4）
| `POST /ai/interpretations` | 🔑 | 提交解读（异步，返回任务 id） |
| `GET /ai/interpretations/{id}` | 🔑 | 查询解读状态与内容 |
| `POST /ai/conversations` | 🔑 | 新建会话并发问 |
| `POST /ai/conversations/{id}/messages` | 🔑 | 追问 |

### 4.11 系统（2）
`GET /actuator/health` 🔓；`GET /swagger-ui.html` 🔓（仅 dev）。

**页面清单**：无前端工程（Out of Scope）。演示页面 = Swagger UI（`/swagger-ui.html`，dev 开放），README 提供按验收链路的调用顺序示例。

---

## 五、设计一致性核对

| 项 | 本设计 | 基线出处 | 一致 |
|---|---|---|---|
| 表数 18（系统5+预约3+流程2+报告AI 4+档案随访4） | ✅ | EXECUTION_PLAN §2.1 / PLAN_SUMMARY C 裁定（裁菜单表 2 张、加模板表 1 张） | ✅ |
| 无 Redis、缓存黑名单用 Caffeine | ✅ | PLAN_SUMMARY C2 | ✅ |
| AI 走 Mock 隔离 | ✅ | PLAN_SUMMARY C3 | ✅ |
| 五级系统角色 + user_type 业务角色合并 | ✅ | PLAN_SUMMARY C4 | ✅ |
| 端口 8080、UTF-8、JAVA_HOME 注入 | ✅ | PLAN_SUMMARY §4.1 | ✅ |
