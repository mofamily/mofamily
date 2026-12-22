// 图谱节点与边：墨库的关系数据契约。
// 节点=文档/需求/技能/记忆条目/提交；边=引用/取代/归属/演进。

import { randomUUID } from 'node:crypto';
import { SCHEMA_VERSION } from './constants.ts';

export interface GraphNode {
  id: string;
  kind: 'doc' | 'req' | 'skill' | 'memory' | 'commit';
  path: string;
  title: string;
  time: string;
  schema_version: number;
}

export interface GraphEdge {
  from: string;
  to: string;
  kind: 'references' | 'supersedes' | 'belongs' | 'evolved-to';
  time: string;
  /** 溯源：哪次提交/哪行文本产生了这条边。 */
  evidence: string | null;
  schema_version: number;
}

const NODE_KINDS = new Set(['doc', 'req', 'skill', 'memory', 'commit']);
const EDGE_KINDS = new Set(['references', 'supersedes', 'belongs', 'evolved-to']);

function asISO(value: unknown): string {
  if (typeof value === 'string') {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return new Date().toISOString();
}

export function normalizeGraphNode(input: unknown): GraphNode {
  const source = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  return {
    id: typeof source.id === 'string' && source.id ? source.id : randomUUID(),
    kind: typeof source.kind === 'string' && NODE_KINDS.has(source.kind)
      ? source.kind as GraphNode['kind']
      : 'doc',
    path: typeof source.path === 'string' ? source.path : '',
    title: typeof source.title === 'string' ? source.title : '',
    time: asISO(source.time),
    schema_version: typeof source.schema_version === 'number' && source.schema_version > 0
      ? source.schema_version
      : SCHEMA_VERSION.graph,
  };
}

export function normalizeGraphEdge(input: unknown): GraphEdge {
  const source = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  return {
    from: typeof source.from === 'string' ? source.from : '',
    to: typeof source.to === 'string' ? source.to : '',
    kind: typeof source.kind === 'string' && EDGE_KINDS.has(source.kind)
      ? source.kind as GraphEdge['kind']
      : 'references',
    time: asISO(source.time),
    evidence: typeof source.evidence === 'string' && source.evidence ? source.evidence : null,
    schema_version: typeof source.schema_version === 'number' && source.schema_version > 0
      ? source.schema_version
      : SCHEMA_VERSION.graph,
  };
}
