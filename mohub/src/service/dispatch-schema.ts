// 派发指令的归一化校验（不引 zod——内核同款手写归一化模式）。

export interface DispatchCommand {
  project: string;
  instruction: string;
  memoryPack?: string;
  /** 任务重量：轻活（梳理/查询）始终可派；重活（开发/重构）紧张档拦截。 */
  taskType?: 'light' | 'heavy';
}

/** 轻/重分类启发式：指令较长或含开发类关键词 → heavy；其余 → light。 */
export function classifyTaskType(instruction: string): 'light' | 'heavy' {
  const text = instruction.toLowerCase();
  const heavyKeywords = ['重构', '实现', '开发', '架构', '设计', '迁移', 'rewrite', 'implement', 'refactor', 'build', 'develop'];
  if (instruction.length > 200) return 'heavy';
  if (heavyKeywords.some(kw => text.includes(kw))) return 'heavy';
  return 'light';
}

/** 任意输入 → 合法 DispatchCommand；非法抛错（端点层映射 400）。 */
export function DispatchSchema(input: unknown): DispatchCommand {
  const source = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  const project = typeof source.project === 'string' && source.project.trim() ? source.project.trim() : '';
  const instruction = typeof source.instruction === 'string' && source.instruction.trim() ? source.instruction.trim() : '';
  if (!project) throw new Error('project 必填');
  if (!instruction) throw new Error('instruction 必填');
  const command: DispatchCommand = { project, instruction };
  if (typeof source.memoryPack === 'string' && source.memoryPack) command.memoryPack = source.memoryPack;
  // taskType：调用方可显式传入；未传则按指令内容自动分类。
  if (source.taskType === 'light' || source.taskType === 'heavy') command.taskType = source.taskType;
  else command.taskType = classifyTaskType(instruction);
  return command;
}
