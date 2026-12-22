// FamilyAdapter SPI（v0.2 冻结）：外部 agent 软件的统一接入面。
// 读取必须可取消；写入必须先备份/事务化，并返回真实备份路径。

import type { MemoryEntry } from '../schema/memory.ts';
import type { SkillPack } from '../schema/skill.ts';

/** 安装/定位/版本探测结果：适配器在做什么之前先回答"上游在不在、在哪"。 */
export interface ProbeResult {
  installed: boolean;
  version: string | null;
  /** 数据目录（会话/记忆/配置的根）。 */
  dataDir: string | null;
  /** 支持的派发通道（墨枢派发引擎按此降级）。 */
  dispatchChannels: Array<'deeplink' | 'argv' | 'clipboard'>;
  note?: string;
}

export interface SessionSummary {
  id: string;
  project: string;
  title: string;
  time: string;
  /** 进行中判定（活动信号：mtime 阈值/锁文件——由适配器按 R 调研结论实现）。 */
  active: boolean;
}

export interface AgentStatus {
  /** 运行状态（进程/端口/锁文件探测）。 */
  running: boolean;
  /** 余量等级（墨枢积分感知调度用；v1 为用户手动标记的镜像）。 */
  quotaLevel: 'plenty' | 'normal' | 'tight';
}

export interface DispatchCommand {
  project: string;
  /** 指令正文。 */
  instruction: string;
  /** 随任务携带的记忆包内容（可选）。 */
  memoryPack?: string;
}

export type DispatchOutcome =
  | { ok: true; channel: 'deeplink' | 'argv' | 'clipboard'; state: 'delivered' }
  | { ok: false; channel: string | null; error: string };

export interface WriteResult {
  ok: boolean;
  written: number;
  /** 备份文件路径（写回纪律：先备份 .bak）。 */
  backupPath?: string;
  error?: string;
}

/** 外部 agent 适配器的统一契约（draft）。 */
export interface FamilyAdapter {
  readonly id: string;
  probe(): Promise<ProbeResult>;
  /** 最近会话（墨枢状态聚合）。 */
  sessions(opts?: { limit?: number; before?: string; signal?: AbortSignal }): Promise<SessionSummary[]>;
  /** 记忆读写。 */
  memory(): {
    read(): Promise<MemoryEntry[]>;
    write(entries: MemoryEntry[], opts?: { signal?: AbortSignal }): Promise<WriteResult>;
  };
  /** 技能读写。 */
  skills(): {
    list(): Promise<SkillPack[]>;
    install(pack: SkillPack, target: string, opts?: { signal?: AbortSignal }): Promise<WriteResult>;
    uninstall(pack: SkillPack, target: string, opts?: { signal?: AbortSignal }): Promise<WriteResult>;
  };
  /** 任务派发（墨枢）；通道按 probe 结果降级。 */
  dispatch(command: DispatchCommand): Promise<DispatchOutcome>;
  /** 运行状态与余量（墨枢调度用）。 */
  status(): Promise<AgentStatus>;
}
