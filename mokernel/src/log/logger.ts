export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogRecord {
  level: LogLevel;
  time: string;
  scope: string;
  event: string;
  fields: Record<string, unknown>;
}

export interface Logger {
  debug(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
  child(scope: string): Logger;
}

export interface LoggerOptions {
  scope?: string;
  level?: LogLevel;
  sink?: (record: LogRecord) => void;
  redact?: string[];
}

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const SENSITIVE_KEY = /(?:token|authorization|password|secret|api[-_]?key|credential)/i;

export function createLogger(options: LoggerOptions = {}): Logger {
  const threshold = LEVELS[options.level ?? 'info'];
  const extraKeys = (options.redact ?? []).map(key => key.toLowerCase());
  const write = (level: LogLevel, scope: string, event: string, fields: Record<string, unknown> = {}): void => {
    if (!options.sink || LEVELS[level] < threshold) return;
    const safe = sanitize(fields, extraKeys) as Record<string, unknown>;
    try {
      options.sink({ level, time: new Date().toISOString(), scope, event, fields: safe });
    } catch { /* 日志旁观者不得反噬业务 */ }
  };
  const make = (scope: string): Logger => ({
    debug: (event, fields) => write('debug', scope, event, fields),
    info: (event, fields) => write('info', scope, event, fields),
    warn: (event, fields) => write('warn', scope, event, fields),
    error: (event, fields) => write('error', scope, event, fields),
    child: child => make(`${scope}.${child}`),
  });
  return make(options.scope ?? 'mofamily');
}

function sanitize(value: unknown, extraKeys: string[], depth = 0): unknown {
  if (depth > 8) return '[Truncated]';
  if (Array.isArray(value)) return value.map(item => sanitize(item, extraKeys, depth + 1));
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (!value || typeof value !== 'object') return value;
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    output[key] = SENSITIVE_KEY.test(key) || extraKeys.includes(key.toLowerCase()) ? '[Redacted]' : sanitize(item, extraKeys, depth + 1);
  }
  return output;
}
