// 能力描述接口（capability manifest）：每个家族软件声明"我是谁、我提供什么、我接受什么"。
// 墨枢靠它发现软件，墨忆靠它确定收集范围。

import { randomUUID } from 'node:crypto';

/** 产品声明自己的 MCP 入口（§11 网关发现用）。入口必须已按方案 A 走 HTTP/只读快照，绝不抢写锁。 */
export interface CapabilityMcp {
  command: string;
  args: string[];
}

export interface CapabilityManifest {
  /** 本次进程实例的唯一标识；旧实例不得心跳或摘除新实例的分片。 */
  instanceId: string;
  /** 产品 id（mohub/momemo/mokb/molens）。 */
  id: string;
  /** 中文显示名。 */
  name: string;
  version: string;
  /** 实际监听端口（占用回退后的真实值——registry 是端口的唯一真源）。 */
  port: number;
  pid: number;
  /** 提供的能力列表（如 dispatch/aggregate/ledger/memory-search）。 */
  capabilities: string[];
  /** 本产品数据目录。 */
  dataDir: string;
  startedAt: string;
  /** 心跳时间戳——TTL 过滤的依据。 */
  lastSeen: string;
  /** 可选 MCP 入口声明（旧产品没有也不影响网关发现其它能力）。 */
  mcp?: CapabilityMcp;
}

export interface DefineCapabilityInput {
  id: string;
  name?: string;
  version: string;
  port: number;
  capabilities: string[];
  dataDir: string;
  mcp?: CapabilityMcp;
}

/** 构造一份完整的 manifest（pid/startedAt/lastSeen 由内核补齐）。 */
export function defineCapability(input: DefineCapabilityInput, now: Date = new Date()): CapabilityManifest {
  const nowISO = now.toISOString();
  return {
    id: input.id,
    instanceId: randomUUID(),
    name: input.name ?? input.id,
    version: input.version,
    port: input.port,
    pid: process.pid,
    capabilities: [...input.capabilities],
    dataDir: input.dataDir,
    ...(input.mcp ? { mcp: { command: input.mcp.command, args: [...input.mcp.args] } } : {}),
    startedAt: nowISO,
    lastSeen: nowISO,
  };
}
