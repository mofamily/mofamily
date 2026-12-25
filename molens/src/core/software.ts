// 发起方软件归一化（2026-12-24 优化）：上游 software 常为 HTTP User-Agent 原值
// （node / undici / curl/8.22.0 / WorkBuddy/5.11.3 ...），直接当「接出方」展示不可读。
// 归一化只作用于展示与分组，原始 UA 永远保留在 raw_payload，不改写账本。

export function normalizeSoftware(software: string, upstream = '', source = ''): string {
  const s = String(software || '').trim();
  if (!s || s === 'unknown') return '未知客户端';
  if (s === 'mofang' || source === 'mofang') return '墨坊 MoForge';
  if (s === 'dsh' || source === 'dsh') return 'DSH';
  if (/WorkBuddy/i.test(s)) return 'WorkBuddy';
  if (/deepseek-harness/i.test(s)) return 'DeepSeek Harness';
  if (/Claude/i.test(s)) return 'Claude Code';
  if (/Codex/i.test(s)) return 'Codex';
  if (/Qoder/i.test(s)) return 'Qoder';
  if (/Cursor/i.test(s)) return 'Cursor';
  if (/Trae/i.test(s)) return 'TRAE';
  if (/PowerShell/i.test(s)) return 'PowerShell 脚本';
  if (/^curl\//i.test(s)) return 'curl 脚本';
  if (/^node$/i.test(s) || /^undici/i.test(s)) {
    return upstream === 'atomcode' ? 'AtomCode 客户端' : upstream === 'opencode' ? 'OpenCode 客户端' : 'Node 客户端';
  }
  if (/^OpenAI\/JS/i.test(s)) return 'OpenAI SDK 客户端';
  if (/^Mozilla\//i.test(s)) return '浏览器客户端';
  return s.length > 40 ? `${s.slice(0, 37)}…` : s;
}
