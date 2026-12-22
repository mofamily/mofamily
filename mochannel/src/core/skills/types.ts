// 技能定义：把「某个步骤里具体怎么做」从流程代码里拿出来，变成一份带版本号的声明。
// 流程（状态机、决策门、产物出口）不变；换提示词只需改技能并升版本。
// 设计见 docs/mochannel/design/技能化与Agent设计.md。

/** 技能能用的工具：mofang.chat = 把请求交给 agent（墨坊）；其余是来源获取 agent 的动作。 */
export type SkillTool = 'mofang.chat' | 'inspect_page' | 'finish' | 'give_up';

export interface Skill {
  /** 技能编号（稳定不变）。 */
  id: string;
  /** 提示词或输出约定一改就升版本；调用记录里会记下用的是哪个版本。 */
  version: string;
  /** 用途说明。 */
  purpose: string;
  /** 系统提示词。 */
  systemPrompt: string;
  /** 输出格式。 */
  output: 'json' | 'text';
  /** 这个技能允许使用的工具（只是声明，供查看与后续校验；真正能调用的接口由运行器决定）。 */
  tools: SkillTool[];
}

export type SkillMessage = { role: 'system' | 'user' | 'assistant'; content: string };
