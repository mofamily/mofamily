// 智能派发推荐（V17 墨枢改版，"余量感知派发"落地）：
// 用户只写指令，墨枢按「指令命中项目 → 运行状态 → 余量」三步推荐派发目标与理由。
// 纯函数无 IO：ctx 由 renderer 组装（sessionsAll/statusAll/quotaGet 的返回），可直接 node:test。
//
// 规则：
//   1) 指令（小写归一）包含某最近会话的 project 名（≥2 字符防误命中）→ 推荐该项目所在软件；
//      同软件命中多项目取会话列表靠前（最近）的；多软件命中取运行中且余量非紧张者优先。
//   2) 未命中 → 在有派发通道的软件里按 (运行中, 余量) 打分推荐：running && plenty 最优，
//      running && normal 次之，tight 一律降权（余量感知）；workbuddy/mofang 有通道，qoder v1 无。
//   3) 理由（reasons）随推荐返回——UI 明示"为什么推荐它"，解决"用户完全不知道"的抱怨。

export interface RecommendCtx {
  statuses: Record<string, { running: boolean }>;
  quotas: Record<string, string>;
  sessions: Record<string, Array<{ project: string }>>;
  /** 有派发通道的软件集合（qoder v1 只读无通道）。 */
  dispatchable: string[];
}

export interface Recommendation {
  software: string | null;
  project: string | null;
  /** 推荐理由（UI 展示顺序）。 */
  reasons: string[];
  /** 项目是否由指令命中（false = 兜底推荐，用户可能需要自改项目）。 */
  matched: boolean;
}

function quotaText(level: string | undefined): string {
  if (level === 'plenty') return '余量充足';
  if (level === 'tight') return '余量紧张';
  return '余量一般';
}

const LABELS: Record<string, string> = { workbuddy: 'WorkBuddy', mofang: '墨坊', qoder: 'Qoder' };
function label(sw: string): string {
  return LABELS[sw] ?? sw;
}

function quotaRank(level: string | undefined): number {
  if (level === 'plenty') return 0;
  if (level === 'normal') return 1;
  return 2;
}

/** 指令文本 → 命中的项目（大小写不敏感包含匹配；project 归一去重保序）。 */
export function matchProject(instruction: string, projects: string[]): string | null {
  const text = instruction.toLowerCase();
  if (!text.trim()) return null;
  for (const project of projects) {
    const name = project.toLowerCase().trim();
    if (name.length >= 2 && text.includes(name)) return project;
  }
  return null;
}

/** 智能推荐主入口。无可派发目标（ctx.dispatchable 为空）时 software=null（UI 隐藏推荐条）。
 * dispatchable 由调用方按 probe.dispatchChannels 组装（qoder v1 无通道自然不在列）——本函数信任该清单。 */
export function recommendDispatch(instruction: string, ctx: RecommendCtx): Recommendation {
  const dispatchable = ctx.dispatchable.filter(sw => ctx.statuses[sw] !== undefined);
  if (!dispatchable.length) return { software: null, project: null, reasons: [], matched: false };

  // 1) 指令命中项目：遍历各可派发软件的最近会话项目（保序=最近的在前）
  for (const sw of dispatchable) {
    const projects = [...new Set((ctx.sessions[sw] ?? []).map(s => s.project).filter(Boolean))];
    const project = matchProject(instruction, projects);
    if (!project) continue;
    const running = ctx.statuses[sw]?.running === true;
    const reasons = [`指令命中项目「${project}」的最近会话`,
      running ? `${label(sw)}运行中` : `${label(sw)}未运行，派发将调起`,
      quotaText(ctx.quotas[sw])];
    return { software: sw, project, reasons, matched: true };
  }

  // 2) 兜底：运行状态 × 余量打分（tight 降权；未运行再降——调起有摩擦）
  const scored = dispatchable
    .map(sw => {
      const running = ctx.statuses[sw]?.running === true;
      const rank = (running ? 0 : 10) + quotaRank(ctx.quotas[sw]);
      return { sw, running, rank };
    })
    .sort((a, b) => a.rank - b.rank);
  const best = scored[0];
  const reasons = ['指令未命中最近项目，按运行状态与余量推荐',
    best.running ? '该软件运行中，派发直达' : '该软件未运行，派发将调起',
    quotaText(ctx.quotas[best.sw])];
  return { software: best.sw, project: null, reasons, matched: false };
}
