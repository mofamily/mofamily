// 专用只读适配器 SPI（2026-12-24）：每款 AI agent 一个独立文件，统一入账契约。
// 纪律：只读源文件、state 快照幂等、负差额不造事件、缺失字段记 null 不猜数、绝不联网。
//
// 2026-12-27 P3-2 两段式改造（见 docs/molens/design/墨镜功能分析与P3设计.md §15.2）：
// 原 SPI 的 collect() 同时做「读源文件 + 写账本 + 写游标」⇒ 14 款适配器只能串行（实测 38s/轮），
// 且按原文「并行读 + 顺序写」根本实现不了（适配器自己开事务写账本）。
// 现在拆成两段：
//   read()  —— 只读源文件，产出事件 + 下一游标快照，**不写账本、不写游标**（可并行）；
//   入账/游标 —— 主进程统一做（写顺序、一轮只落盘一次；游标只在入账成功后推进）。
// 游标形态各适配器同构（CursorState: version + files），所以主进程能统一写盘。

import type { CallEvent } from '@mofamily/kernel';
import type { CursorState } from './state.ts';
import type { Capability, Granularity } from '../registry.ts';

/** 第一段（读）的结果：事件 + 下一游标（未入账、未落盘）。 */
export interface AdapterReadResult {
  ok: boolean;
  error?: string;
  /** 本轮产出的事件数（未入账）。 */
  emitted: number;
  /** 读过的文件/行数（用于 UI 回显）。 */
  rows: number;
  /** 本轮产出事件。 */
  events: CallEvent[];
  /** 入账成功后要写的游标快照；null = 该适配器无游标（每轮全量重读，靠幂等键去重）。 */
  state: CursorState | null;
  /**
   * **源路径变更**信号：游标里记得的文件一个都没在当前扫描结果里出现
   * ⇒ 用户换了机器 / 改了家目录 / 搬了盘符 ⇒ 游标失配，会按新路径重扫一遍。
   * 数据不会重复（幂等键是内容 hash），但用户需要知道「为什么又扫了一遍」。
   */
  pathsChanged?: boolean;
  /** 有文件因「疑似协议不匹配且零产出」暂停推进游标 ⇒ 主进程不得记源指纹（否则下轮被门控跳过、永不重试）。 */
  stalled?: boolean;
}

/** 一轮采集后每款适配器的回显（主进程合并入账后回摊）。 */
export interface AdapterResult {
  id: string;
  ok: boolean;
  error?: string;
  emitted: number;
  inserted: number;
  duplicates: number;
  rows: number;
  /** 这一轮被指纹门控跳过（源没变化，没读文件）——采集报告用它显示「无变化（跳过读取）」而不是「新增 0 条」。 */
  skipped?: boolean;
}

export interface SourceAdapter {
  id: string;
  label: string;
  granularity: Granularity;
  capabilities: Capability[];
  /** 只读定位本机数据文件；不存在返回 null，不抛错。 */
  locate(env?: NodeJS.ProcessEnv): Promise<string | null>;
  /** 第一段：只读源文件 → 产出事件 + 下一游标。不写账本、不写游标。 */
  read(opts: { stateFile: string; env?: NodeJS.ProcessEnv; file?: string }): Promise<AdapterReadResult>;
  /**
   * **源指纹**（可选）：本机源「有没有变」的廉价判据（文件集合的 mtime+size 哈希）。
   * 主进程拿它做门控：指纹没变 ⇒ 这一轮不必再读这个源（源没变就不可能有新数据）⇒ 省掉整轮读盘。
   * - 算不出来就返回 null ⇒ **不跳过**（宁可多读一次，不能漏采）；
   * - 只在「这个源之前成功采过」（游标文件在）时才允许跳过。
   */
  fingerprint?(opts: { env?: NodeJS.ProcessEnv; file?: string }): Promise<string | null>;
}

/** 空读结果（未安装/无文件时返回；ok=true 表示「没数据」而非「出错」）。 */
export function emptyResult(): AdapterReadResult {
  return { ok: true, emitted: 0, rows: 0, events: [], state: null };
}

/** 给事件补 schema_version（缺省 1）的直通转换。 */
export function toAdapterEvent(input: CallEvent): CallEvent {
  return {
    ...input,
    schema_version: input.schema_version ?? 1,
  };
}
