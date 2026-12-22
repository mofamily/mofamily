# V2 验证记录：DuckDB + DuckPGQ 属性图查询

> 日期 2026-11-20 · 状态：**通过（带版本约束）** · 验证脚本 `mokb/scripts/v2-duckpgq.ts`

## 结论

**可用，但 DuckDB 必须锁定 1.5.6**——`@duckdb/node-api@2.0.0-r.1`（DuckDB v2.0.0）下 duckpgq 社区扩展虽能 `LOAD` 成功，但 parser 语法未注入（`GRAPH_TABLE`/`CREATE PROPERTY GRAPH` 均 Parser Error，实测扩展 build 与 v2.0.0 不兼容）。降级 `@duckdb/node-api@1.5.6-r.2` 全链路通过。

## 实测通过项

| 项 | 结果 |
|---|---|
| INSTALL duckpgq FROM community（联网下载） | ✅ |
| ATTACH SQLite 文件（TYPE sqlite）+ USE kb | ✅ 零冗余查询（kb.db 就是真源） |
| CREATE PROPERTY GRAPH（VERTEX TABLES / EDGE TABLES 官方语法） | ✅ |
| GRAPH_TABLE 两跳（a→b→c） | ✅ `req1→design1→dev1` |
| GRAPH_TABLE 一跳 + WHERE 过滤 | ✅ |

## 语法要点（踩坑记录）

1. **属性图 DDL 用官方形态**（非 SQL:2023 草稿的 VERTICES 写法）：

```sql
CREATE PROPERTY GRAPH kb_graph
  VERTEX TABLES (nodes)
  EDGE TABLES (edges
    SOURCE KEY (src_id) REFERENCES nodes (id)
    DESTINATION KEY (dst_id) REFERENCES nodes (id)
    LABEL ref);
```

2. attach 后需 `USE kb`——表名不带库前缀（`kb.nodes` 会解析失败）。
3. MATCH 里的 label 默认 = 表名（`nodes`）；自定义 label 用 `LABEL xxx` 且注意保留字（`node` 是保留字，撞名报 syntax error）。
4. COLUMNS 别名 `end` 等保留字需双引号。

## Electron main ABI

`@duckdb/node-api` 为原生模块——**待 T1.1 脚手架后在 Electron main 实测**；失败按统一规范降级（独立 Node 子进程跑 DuckDB，Electron 走 IPC）。

## 依赖锁定

```json
"@duckdb/node-api": "1.5.6-r.2"
```

升级 DuckDB 前必须重跑本验证（回归项）。
