// 错误文案人性化：底层 Error.message（英文 / 系统错误码）直接展示对用户不友好；
// 常见错误映射成中文提示 + 保留原文片段（排障时仍能看到真因）。
const RULES: Array<[RegExp, string]> = [
  [/ENOENT|no such file/i, '找不到文件或目录（可能尚未安装该软件，或路径被移动）'],
  [/EACCES|EPERM|permission denied/i, '没有访问权限（请检查目录权限，或文件正被占用）'],
  [/EADDRINUSE|address already in use/i, '端口被占用（账本端点会自动降级，不影响采集与界面）'],
  [/ECONNREFUSED|fetch failed|ENOTFOUND|network/i, '无法连接（本地服务未启动或网络不可用）'],
  [/ETIMEDOUT|timeout|timed out/i, '操作超时（可稍后重试）'],
  [/SQLITE|sql\.js|database is locked/i, '账本读写失败（账本文件可能正被占用）'],
  [/Unexpected token|is not valid JSON|JSON at position/i, '数据格式不对（文件内容可能损坏）'],
  [/ENOSPC|no space left/i, '磁盘空间不足'],
];

/** 把底层错误转成用户能看懂的一句话（带原文片段，便于排障）。 */
export function friendlyError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '未知错误');
  const hit = RULES.find(([re]) => re.test(raw));
  if (!hit) return raw;
  return `${hit[1]}（${raw.slice(0, 120)}）`;
}
