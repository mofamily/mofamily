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

/** 是否为合法时刻字符串（yyyy-MM-ddTHH:mm、到分或到秒 / 带毫秒均可）。 */
export function isDateTimeString(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) && !Number.isNaN(new Date(value).getTime());
}

const LOCAL_DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?/;
/** 带显式时区（Z / ±HH:mm / ±HHmm）的 ISO 时刻。 */
const ZONED_DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})$/i;

/**
 * 带时区时刻 → ISO（P1-3）：按该时区的墙上时间计算，保留「末位包含」语义
 * （无秒 ⇒ 整分 59.999；有秒无毫秒 ⇒ .999；带毫秒精确）。
 * 旧实现用本地正则重拼日期并丢掉 Z/±HH:mm 后缀 ⇒ UTC 时刻被当成本地时间（东八区偏 8 小时）。
 */
function zonedISO(value: string, end: boolean): string | null {
  const m = ZONED_DATE_TIME_RE.exec(value);
  if (!m) return null;
  const [, y, mo, d, h, mi, sec, msRaw, tzRaw] = m;
  const hasSec = sec !== undefined;
  const hasMs = msRaw !== undefined;
  const ms = hasMs ? msRaw.padEnd(3, '0').slice(0, 3) : end ? '999' : '000';
  const s = hasSec ? sec : end ? '59' : '00';
  const tz = tzRaw.toUpperCase() === 'Z'
    ? 'Z'
    : tzRaw.includes(':') ? tzRaw : `${tzRaw.slice(0, 3)}:${tzRaw.slice(3)}`;
  return new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}.${ms}${tz}`).toISOString();
}

/** ISO 时刻 → 本地 MM-DD HH:mm（采集历史等列表展示用；旧前端直接 slice UTC 字符串会偏时区）。 */
export function formatLocalMonthDayTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 本地时刻对象 → 本地 yyyy-MM-ddTHH:mm:ss（不带毫秒，供前端快捷范围 / 展示用）。 */
export function formatLocalDateTime(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * 自然日窗口：近 N 天（含今天）= 今天往前 N-1 天的 00:00:00 ~ 当前时刻（秒级）。
 * days=1 即「今天」：今天 00:00:00 ~ 当前时刻。
 */
export function naturalDayRange(days: number, now: Date = new Date()): { from: string; to: string } {
  const n = Math.max(1, Math.floor(days));
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (n - 1), 0, 0, 0, 0);
  return {
    from: `${localDay(start.toISOString())}T00:00:00`,
    to: formatLocalDateTime(now),
  };
}

/** 范围起点：时刻串解析成本地时刻（缺省分秒按 0），自然日取当天零点。 */
export function rangeStartISO(value: string): string {
  if (!isDateTimeString(value)) return dayStartISO(value);
  const zoned = zonedISO(value, false);
  if (zoned) return zoned;
  const m = LOCAL_DATE_TIME_RE.exec(value);
  if (!m) return new Date(value).toISOString();
  const ms = m[7] ? Number(m[7].padEnd(3, '0')) : 0;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), m[6] ? Number(m[6]) : 0, ms).toISOString();
}

/**
 * 范围终点：自然日取当天 23:59:59.999；时刻串按所选精度的**末位**包含：
 * 到分（HH:mm）⇒ 该分 59.999；到秒（HH:mm:ss）⇒ 该秒 .999；带毫秒则按原值精确比较。
 */
export function rangeEndISO(value: string): string {
  if (!isDateTimeString(value)) return dayEndISO(value);
  const zoned = zonedISO(value, true);
  if (zoned) return zoned;
  const m = LOCAL_DATE_TIME_RE.exec(value);
  if (!m) return new Date(value).toISOString();
  const hasSecond = m[6] !== undefined;
  const ms = m[7] ? Number(m[7].padEnd(3, '0')) : 999;
  const sec = hasSecond ? Number(m[6]) : 59;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), sec, ms).toISOString();
}

/** 把本地日/时刻范围归一化为 ISO 边界（from 取起点，to 取末位包含）；空值返回 undefined。
 *  采集历史（P1-5）等按文本比较 ISO 的查询统一走这里，避免 yyyy-MM-dd 直接比较排除当天/按 UTC 偏移。 */
export function normalizeLocalRange(fromRaw?: string, toRaw?: string): { from?: string; to?: string } {
  const norm = (raw: string | undefined, end: boolean): string | undefined => {
    if (!raw) return undefined;
    if (isDayString(raw) || isDateTimeString(raw)) return end ? rangeEndISO(raw) : rangeStartISO(raw);
    return raw;
  };
  return { from: norm(fromRaw, false), to: norm(toRaw, true) };
}

/** 跟随当前时间的查询节流（P2-10）：显示时间每秒更新，聚合/明细查询按该间隔触发。 */
export const FOLLOW_QUERY_THROTTLE_MS = 5_000;
export function shouldFollowQuery(nowMs: number, lastQueryMs: number, busy: boolean, throttleMs = FOLLOW_QUERY_THROTTLE_MS): boolean {
  return !busy && nowMs - lastQueryMs >= throttleMs;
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
