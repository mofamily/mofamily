// 专用只读适配器 SPI（2026-12-24）：每款 AI agent 一个独立文件，统一入账契约。
// 纪律：只读源文件、state 快照幂等、负差额不造事件、缺失字段记 null 不猜数、绝不联网。

import type { CallEvent } from '@mofamily/kernel';
import type { Ledger } from '../../ledger.ts';
import type { Capability, Granularity } from '../registry.ts';

export interface AdapterResult {
  ok: boolean;
  error?: string;
  emitted: number;
  inserted: number;
  duplicates: number;
  rows: number;
}

export interface SourceAdapter {
  id: string;
  label: string;
  granularity: Granularity;
  capabilities: Capability[];
  /** 只读定位本机数据文件；不存在返回 null，不抛错。 */
  locate(env?: NodeJS.ProcessEnv): Promise<string | null>;
  /** 采集一轮；stateFile 位于墨镜自己的数据目录。 */
  collect(opts: { ledger: Ledger; stateFile: string; env?: NodeJS.ProcessEnv; file?: string }): Promise<AdapterResult>;
}

export function emptyResult(): AdapterResult {
  return { ok: true, emitted: 0, inserted: 0, duplicates: 0, rows: 0 };
}

export function toAdapterEvent(input: CallEvent): CallEvent {
  return {
    ...input,
    schema_version: input.schema_version ?? 1,
  };
}
