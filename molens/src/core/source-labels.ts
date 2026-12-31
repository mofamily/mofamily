// 来源中文名（唯一真源）：左栏导航 / 日历图例 / 悬浮提示 / 来源矩阵共用，避免每处各维护一份。
// 只用于展示；账本里存的永远是 source id。

const SOURCE_LABELS: Record<string, string> = {
  bridge: '墨桥', mofang: '墨坊', dsh: 'DSH',
  workbuddy: 'WorkBuddy', codearts: 'CodeArts', minimax: 'MiniMax Code',
  qwen: '千问 CLI', qianwen: '千问客户端', lingxi: 'WPS 灵犀', xiaohuanxiong: '商汤小浣熊',
  claude: 'Claude Code', atomcode: 'AtomCode', codex: 'Codex',
  cagent: 'cagent', zcode: 'ZCode', autoclaw: 'AutoClaw',
  qoder: 'Qoder', 'qoder-cn': 'Qoder CN', 'qoderwork-cn': 'QoderWork CN',
  marvis: 'Marvis', lingma: '灵码 Lingma',
  pi: 'Pi', iflow: 'iFlow',
  teleagent: 'TeleAgent', trae: 'Trae', deveco: '华为 DevEco Code',
};

/** source id → 展示名；自定义来源显示「自定义：<id>」，未知 id 原样返回。 */
export function sourceLabel(id: string): string {
  if (SOURCE_LABELS[id]) return SOURCE_LABELS[id];
  return id.startsWith('custom-') ? `自定义：${id}` : id;
}

/** 只读视图（避免调用方误改）。 */
export const SOURCE_LABEL_MAP: Readonly<Record<string, string>> = Object.freeze({ ...SOURCE_LABELS });
