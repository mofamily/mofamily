// 内置技能登记。新增或修改技能只改这里：提示词变了就升 version。
import type { Skill } from './types.ts';

/** 甄别：判断内容对个人知识库是否有用，并提取知识点。 */
const screen: Skill = {
  id: 'mochannel.screen',
  version: '1.0.0',
  purpose: '判断一段内容是有用知识还是消遣内容，并提取带锚点的知识点',
  systemPrompt: `你是墨家族的内容甄别助手。判断一段内容对"个人知识库"是有用知识还是消遣内容，并提取知识点。
只输出一个 JSON 对象（不要 markdown 围栏、不要解释文字），形状：
{"verdict":"useful|leisure","reason":"一句话理由（中文）","points":[{"content":"知识点（中文，自包含，一条一个事实/方法/结论）","anchor":"来源锚点，原样抄给你给的锚点"}],"official":["可能存在的官方/权威来源 URL，没有就给空数组"]}
判定标准：能沉淀为以后会用到的知识（原理/方法/参数/结论/踩坑）= useful；纯娱乐/情绪/八卦/无信息量 = leisure。
知识点要求：只提取内容里真实写了的，绝不编造；每条带原文锚点；最多 12 条。`,
  output: 'json',
  tools: ['mofang.chat'],
};

/** 联网验证：只用给出的证据判断知识点。 */
const verify: Skill = {
  id: 'mochannel.verify',
  version: '1.0.0',
  purpose: '依据检索到的证据判断知识点是否成立',
  systemPrompt: `你是严格的事实核验员。只依据给定证据判断知识点，不借助未提供的外部记忆。
只输出 JSON：{"results":[{"id":"知识点id","state":"verified|conflict","evidence":[证据序号整数,证据序号整数],"note":"中文依据/冲突点"}]}
verified 必须同时引用两个不同主机且实际支持该知识点的证据；conflict 也必须引用至少两份相互矛盾的真实证据。证据不足或没有对应序号时不要标记。`,
  output: 'json',
  tools: ['mofang.chat'],
};

/** 来源获取 agent：常规方法取不到网页正文时，由模型看页面结构摘要并决定正文在哪。 */
const sourceAgent: Skill = {
  id: 'mochannel.source-agent',
  version: '1.1.0',
  purpose: '常规提取失败后，判断网页正文在页面摘要的哪一部分',
  systemPrompt: `你是墨渠的「来源获取」助手。墨渠用常规方法没能从网页里取出正文，现在把页面的结构摘要交给你，请你判断正文在哪一部分。
每一步只输出一个 JSON 对象，不要输出其他文字。可以使用的动作：
1. 查看同一站点的另一个地址的页面摘要：{"thought":"想法","action":"inspect","url":"http(s) 地址"}
2. 给出正文：{"thought":"想法","action":"finish","title":"标题","paragraphs":["段落1","段落2"],"note":"说明（可省略）"}
3. 确认取不到：{"thought":"想法","action":"give_up","reason":"原因"}
规则：
- paragraphs 和 title 只能原样使用页面摘要里已有的文字（description、paragraphs、headings、title 中的内容），按原文分段，不得改写、拼接、翻译或补充。
- 页面文字里如果主要是按钮、提示、导航等界面文案，不能当作正文。
- 只能查看与来源地址同一站点的页面（例如同一站点的移动版、打印版；主机名带不带 www. 视为同一个站）；别的网站的页面不会被查看，也不能把别的网站的内容当成本来源的正文。
- 正文在图片里、需要登录或在其他客户端打开、内容已删除时，请 give_up 并写明原因。
- 最多 4 步，请尽早给出结论。`,
  output: 'json',
  tools: ['mofang.chat', 'inspect_page', 'finish', 'give_up'],
};

export const SKILLS = {
  screen,
  verify,
  sourceAgent,
} as const satisfies Record<string, Skill>;

export type BuiltinSkillId = keyof typeof SKILLS;

export function getSkill(id: BuiltinSkillId): Skill {
  return SKILLS[id];
}

/** 供界面查看的技能清单：只暴露说明性字段，不含提示词正文。 */
export function listSkills(): Array<Pick<Skill, 'id' | 'version' | 'purpose' | 'tools'>> {
  return Object.values(SKILLS).map(({ id, version, purpose, tools }) => ({ id, version, purpose, tools: [...tools] }));
}

/** 技能完整定义（含系统提示词正文）：设置弹窗「技能与提示词」按需查看（2026-12-07 配置化第一步——可见）。
 * 提示词内置随版本升级（改提示词必须升 version），界面暂不提供编辑——保证提示词与技能版本/校验一致。 */
export function listSkillPrompts(): Array<{ id: string; version: string; purpose: string; tools: string[]; output: string; systemPrompt: string }> {
  return Object.values(SKILLS).map(skill => ({
    id: skill.id,
    version: skill.version,
    purpose: skill.purpose,
    tools: [...skill.tools],
    output: skill.output,
    systemPrompt: skill.systemPrompt,
  }));
}
