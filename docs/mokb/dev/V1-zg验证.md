# V1 验证记录：zg（zvec-grep）内嵌可行性

> 日期 2026-11-20 · 状态：**通过（子进程方式）** · zg 0.3.1

## 安装

```powershell
npm install -g @zvec/zvec-grep
```
npm 11 拦 postinstall 警告可忽略（二进制正常，`zg --version` → 0.3.1）。首次 `zg --index` 自动下载本地 embedding 模型 `local/bekko-256-int8`（54 MiB，HuggingFace 失败自动回退 ModelScope——国内网络可用）。

## 索引实测（docs 站点全量）

```
cd G:\15_mofamily\docs && zg --index
→ 248 files / 3781 entities / 20s；索引存 <工作区根>\.zvec-grep\index
```

注意：zg 以**当前工作目录**为工作区根——墨库 service 调用时 spawn 需设 `cwd: <扫描目标目录>`。

## 查询输出结构（文本，锁定 0.3.1）

```
#1 momemo\dev\开发文档.md:41-44
heading: M3 导出与墨枢联调
heading_level: 3
scope: 墨忆 MoMemo 开发文档::二、任务拆解（WBS）
  41: ### M3 导出与墨枢联调
  42: 
  43: - [x] T3.1 记忆包导出：…
```

- 每命中 = `#N <相对路径>:<起-止行>` + heading/heading_level/scope 元数据 + 带行号内容行
- 无 `--json` 选项（`zg --help search` 确认：仅 `--limit <n>` / `--preview <none|short|full|detail>` / `--files` 等）——**墨库以固定文本结构解析**（结构变更 = zg 版本升级，重跑本验证）
- 重定向输出默认 `--preview short`

## 命中质量抽查（V3 一并覆盖）

「记忆包 导出 结构」→ 命中 momemo 开发文档 T3.1 / 蓝图构想 2 / 需求文档——全部语义相关；heading/scope 层级清晰（文档::章节两级），行内容含列表/代码行。

## 调用方式定案

**子进程 spawn（zg 是子进程不是依赖）**：`spawn('zg', [query, '--limit', n], { cwd: <扫描目录> })` 解析文本输出——zg 升级不影响墨库代码，CLI 契约以本记录锁定。
