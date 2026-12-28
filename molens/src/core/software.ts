// 发起方软件归一化（2026-12-26 扩展）：上游 software 常为 HTTP User-Agent 原值
// （node / undici / curl/8.22.0 / WorkBuddy/5.11.3 ...），直接当「接出方」展示不可读。
// 归一化只作用于展示与分组，原始 UA 永远保留在 raw_payload，不改写账本。
// 覆盖本机 38 个候选 agent 的常见 UA 特征，使经墨桥 L1 转发的请求按真实软件名进入「接出方」榜单。

const UA_PATTERNS: Array<[RegExp, string]> = [
  [/WorkBuddy/i, 'WorkBuddy'],
  [/deepseek-harness/i, 'DeepSeek Harness'],
  [/Claude|anthropic/i, 'Claude Code'],
  [/Codex/i, 'Codex'],
  [/QoderWork/i, 'QoderWork'],
  [/Qoder/i, 'Qoder'],
  [/Cursor/i, 'Cursor'],
  [/Trae/i, 'TRAE CN'],
  [/Doubao|豆包/i, '豆包'],
  [/CodeArts/i, 'CodeArts'],
  [/CodeBuddy/i, 'CodeBuddy'],
  [/Lingma|通义灵码/i, '灵码 Lingma'],
  [/JoyCode|joycoder/i, 'JoyCode'],
  [/Gemini/i, 'Gemini CLI'],
  [/iFlow/i, 'iFlow'],
  [/Copilot/i, 'Copilot'],
  [/Kimi/i, 'Kimi'],
  [/OpenCode/i, 'OpenCode'],
  [/Ollama/i, 'Ollama'],
  [/Marvis/i, 'Marvis'],
  [/AtomCode|atomcode/i, 'AtomCode'],
  [/ZCode|zcode/i, 'ZCode'],
  [/AutoClaw|openclaw/i, 'AutoClaw'],
  [/cagent/i, 'cagent'],
  [/mofang/i, '墨坊 MoForge'],
  [/dsh/i, 'DSH'],
  [/PowerShell/i, 'PowerShell 脚本'],
  [/^curl\//i, 'curl 脚本'],
  [/^OpenAI\/JS/i, 'OpenAI SDK 客户端'],
  [/^Mozilla\//i, '浏览器客户端'],
];

/** 发起方软件名归一化：把 UA 原值/来源标识映射成可读产品名（仅影响展示与分组，不改写账本）。 */
export function normalizeSoftware(software: string, upstream = '', source = ''): string {
  const s = String(software || '').trim();
  if (!s || s === 'unknown') return '未知客户端';
  if (s === 'mofang' || source === 'mofang') return '墨坊 MoForge';
  if (s === 'dsh' || source === 'dsh') return 'DSH';
  for (const [re, label] of UA_PATTERNS) if (re.test(s)) return label;
  if (/^node$/i.test(s) || /^undici/i.test(s)) {
    return upstream === 'atomcode' ? 'AtomCode 客户端'
      : upstream === 'opencode' ? 'OpenCode 客户端'
        : upstream === 'zcode' ? 'ZCode 客户端' : 'Node 客户端';
  }
  return s.length > 40 ? `${s.slice(0, 37)}…` : s;
}
