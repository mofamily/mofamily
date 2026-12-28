// 账本**时间口径**（纯函数）：本地自然日、自然日起止（含首尾本地日）、滚动窗口截止点、补零日枚举。
// 所有筛选都先把 from/to/days 换算成 ISO 字符串再与 events.time 比较（账本里 time 存 ISO）。

/** 本地日（总账按人所在时区的自然日，而不是 UTC）。 */
export function localDay(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 10);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 本地自然日 → 当天 00:00:00.000 的 ISO 时刻。 */
export function dayStartISO(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d, 0, 0, 0, 0).toISOString();
}

/** 本地自然日 → 当天 23:59:59.999 的 ISO 时刻。 */
export function dayEndISO(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d, 23, 59, 59, 999).toISOString();
}

/** 是否为合法自然日 yyyy-MM-dd。 */
export function isDayString(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(new Date(`${value}T12:00:00`).getTime());
}

/** 是否为合法时刻字符串（yyyy-MM-ddTHH:mm…）。 */
export function isDateTimeString(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) && !Number.isNaN(new Date(value).getTime());
}

/** 范围起点：时刻串原样转 ISO，自然日取当天零点。 */
export function rangeStartISO(value: string): string {
  return isDateTimeString(value) ? new Date(value).toISOString() : dayStartISO(value);
}

/** 范围终点：时刻串原样转 ISO，自然日取当天 23:59:59.999。 */
export function rangeEndISO(value: string): string {
  return isDateTimeString(value) ? new Date(value).toISOString() : dayEndISO(value);
}

/** 滚动窗口截止点：now 往前 days 天的 ISO 时刻。 */
export function cutoffISO(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

/** 枚举 [from, to] 内每个本地自然日（含首尾；上限 4000 天防跑飞）。 */
export function enumerateDays(from: string, to: string): string[] {
  const out: string[] = [];
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  const cur = new Date(fy, fm - 1, fd, 12);
  const end = new Date(ty, tm - 1, td, 12);
  let guard = 0;
  while (cur <= end && guard++ < 4000) {
    out.push(localDay(cur.toISOString()));
    cur.setDate(cur.getDate() + 1);
  }
  return out;
}
