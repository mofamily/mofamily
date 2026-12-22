// 技能包：墨忆技能分区的最小单元（程序性记忆）。
// sourceDir 指向源库（14_skills）中的目录；checksum 用于增量同步判断。

import { randomUUID } from 'node:crypto';
import { OWNER, SCHEMA_VERSION } from './constants.ts';

export interface SkillPack {
  id: string;
  /** 中文显示名。 */
  name: string;
  /** 功能描述（SKILL.md frontmatter description；技能分区列表展示用）。 */
  description: string;
  /** semver。 */
  version: string;
  /** 可安装的目标 agent（workbuddy/mofang/...）。 */
  targets: string[];
  /** 源库中的目录。 */
  sourceDir: string;
  /** 内容 hash（增量同步判断）。 */
  checksum: string;
  owner: string;
  updated_at: string;
  schema_version: number;
}

export function normalizeSkillPack(input: unknown): SkillPack {
  const source = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  const owner = typeof source.owner === 'string' && (Object.values(OWNER) as string[]).includes(source.owner)
    ? source.owner
    : OWNER.manual;
  return {
    id: typeof source.id === 'string' && source.id.trim() ? source.id : randomUUID(),
    name: typeof source.name === 'string' && source.name.trim() ? source.name : '未命名技能',
    description: typeof source.description === 'string' ? source.description : '',
    version: typeof source.version === 'string' && source.version.trim() ? source.version : '0.0.0',
    targets: Array.isArray(source.targets)
      ? source.targets.filter((t): t is string => typeof t === 'string' && !!t.trim())
      : [],
    sourceDir: typeof source.sourceDir === 'string' ? source.sourceDir : '',
    checksum: typeof source.checksum === 'string' ? source.checksum : '',
    owner,
    updated_at: typeof source.updated_at === 'string' && source.updated_at ? source.updated_at : new Date().toISOString(),
    schema_version: typeof source.schema_version === 'number' && source.schema_version > 0
      ? source.schema_version
      : SCHEMA_VERSION.skill,
  };
}
