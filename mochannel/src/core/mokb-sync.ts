// 墨库自动接入（M1，家族调用）：决策门采纳后把 mochannel out/ 注册成墨库扫描源
// 并触发该前缀增量扫描——用户不用再手动「添加源」（此前手动添加是流程断点，实锤）。
// 调用走内核声明的接口 familyApi.mokb（registry 发现 + 令牌鉴权 + 信封校验），墨库没运行时如实返回提示。

import path from 'node:path';
import { FAMILY_API, familyApi, type FamilyResult } from '@mofamily/kernel';
import { withTrace, type CallRecorder } from './call-log.ts';

export interface MokbSyncResult {
  ok: boolean;
  /** 同步结果文案（给任务 detail——成功带入库统计，失败带出路）。 */
  message: string;
}

const SOURCE_PREFIX = 'mochannel';
type Source = { root?: string; prefix?: string; enabled?: boolean; name?: string };

const normalize = (value: string | undefined): string => String(value ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const isOutSource = (source: Source, outDir: string): boolean => normalize(source.root) === normalize(outDir);

/** 一次墨库调用 + 留痕。对方返回失败时照常把结果交回调用方（由调用方转成给用户的提示），但记录里标为失败。 */
async function kbCall<T>(
  recorder: CallRecorder | undefined,
  path: string,
  request: unknown,
  call: () => Promise<FamilyResult<T>>,
): Promise<FamilyResult<T>> {
  let outcome: FamilyResult<T> = { ok: false, status: 0, error: '未执行' };
  await withTrace(recorder, { stage: 'mokb-sync', target: 'mokb', path, request: JSON.stringify(request) }, async () => {
    const result = await call();
    outcome = result;
    if (!result.ok) throw Object.assign(new Error(result.error), { soft: true });
    return { result: null, model: null, response: JSON.stringify(result.data) };
  }).catch((error: unknown) => {
    if (!(error as { soft?: boolean }).soft) throw error;
  });
  return outcome;
}

/** 把 mochannel 的 out/ 目录注册成墨库扫描源（幂等）并触发该前缀增量扫描。 */
export async function syncMokbSource(outDir: string, env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal, recorder?: CallRecorder): Promise<MokbSyncResult> {
  // 1) 读墨库当前源清单
  const got = await kbCall(recorder, FAMILY_API.mokb.settingsGet, {}, () => familyApi.mokb.getSettings({ env, signal, timeoutMs: 3000 }));
  if (!got.ok) {
    return { ok: false, message: `墨库未运行——产物已写入 out/，启动墨库后在「添加源」选择 ${outDir} 即可` };
  }
  let sources = Array.isArray(got.data.sources) ? got.data.sources : [];
  const existing = sources.find(source => isOutSource(source, outDir));
  if (existing && existing.enabled === false) {
    // 用户在墨库里特意停用过 mochannel 源——尊重停用意图，绝不悄悄重开或重置自定义配置。
    return { ok: false, message: '墨库中 mochannel 扫描源已被停用（保持你的停用设置，产物仍写入 out/）。如需自动入库，请在墨库「数据源」里重新启用' };
  }
  if (!existing) {
    // 2) 追加 mochannel 源——注意 name 用 ASCII：墨库建源时 prefix 从 name 派生（safePrefix 过滤非 ASCII），
    //    中文名会得到空 prefix 混进默认命名空间（集成测试实锤）；首源恒无前缀是墨库存量语义，
    //    生产环境用户已有 docs 首源，mochannel 源排在后面正常拿前缀。
    //    内核 setSettings 只覆盖传入的 sources，分片参数与通知开关按墨库当前值回补。
    const next = [...sources, { name: SOURCE_PREFIX, root: outDir, type: 'dir', ignores: [], enabled: true, prefix: SOURCE_PREFIX }];
    const saved = await kbCall(recorder, FAMILY_API.mokb.settingsSet, { sources: next }, () => familyApi.mokb.setSettings({ sources: next }, { env, signal }));
    if (!saved.ok) return { ok: false, message: `墨库扫描源注册失败：${saved.error}` };
    if (!(saved.data.sources ?? []).some(source => isOutSource(source, outDir) && source.enabled !== false)) {
      return { ok: false, message: '墨库未确认扫描源已保存，请检查墨库数据源配置' };
    }
    if (Array.isArray(saved.data.sources)) sources = saved.data.sources;
  }
  // 3) 只触发本源的增量扫描（扫描是重活：给 30s 预算——超时后扫描仍在墨库后台进行）。
  //    prefix 以墨库归一化后返回的为准：墨库会把首源强制成无前缀（存量语义），
  //    此时若仍按 'mochannel' 过滤会得到"0 文档（无启用源）"却报"已自动入库"。
  const outSource = sources.find(source => isOutSource(source, outDir) && source.enabled !== false);
  const scanPrefix = typeof outSource?.prefix === 'string' ? outSource.prefix : SOURCE_PREFIX;
  const scan = await kbCall(recorder, FAMILY_API.mokb.scan, { prefixes: [scanPrefix] }, () => familyApi.mokb.scan({ prefixes: [scanPrefix] }, { env, signal, timeoutMs: 30_000 }));
  if (!scan.ok) return { ok: true, message: `墨库扫描源已就绪，增量扫描未完成：${scan.error}（墨库侧可手动「增量扫描」）` };
  // 墨库 /api/scan 返回的是扫描结果本身（docs / chunks / aborted / perSource），没有 output 字段——
  // 以前按 output 拼文案，字段不存在，于是不管扫没扫到都只说一句「墨库已自动入库」。
  const data = (scan.data ?? {}) as { docs?: unknown; chunks?: unknown; aborted?: unknown; perSource?: unknown };
  if (data.aborted === true) {
    return { ok: false, message: '墨库这次扫描被中止——产物已写入 out/，已入库的部分保留；请在墨库里对 mochannel 源再做一次「增量扫描」' };
  }
  const docs = typeof data.docs === 'number' ? data.docs : 0;
  const chunks = typeof data.chunks === 'number' ? data.chunks : 0;
  if (docs === 0) {
    return { ok: false, message: '墨库这次扫描没有读到任何文档——产物已写入 out/，但没有入库；请检查墨库里 mochannel 源的目录，或手动「增量扫描」' };
  }
  const base = `墨库已自动入库：${docs} 篇文档 / ${chunks} 个分片`;
  // 某个源建索引失败：分片已入库但检索可能查不到——如实带在后面。
  const failedSources = Array.isArray(data.perSource)
    ? (data.perSource as Array<{ source?: unknown; error?: unknown }>).filter(item => item && typeof item.error === 'string' && item.error)
    : [];
  if (failedSources.length) {
    const first = failedSources[0] as { source?: unknown; error: string };
    return { ok: true, message: `${base}；其中${typeof first.source === 'string' ? `源「${first.source}」` : '有源'}建索引失败：${first.error.slice(0, 160)}（可在墨库里重新扫描）` };
  }
  return { ok: true, message: base };
}

export interface MokbSourceStatus {
  registered: boolean | null;
  message: string;
}

export async function mokbSourceStatus(outDir: string, env: NodeJS.ProcessEnv = process.env): Promise<MokbSourceStatus> {
  const got = await familyApi.mokb.getSettings({ env, timeoutMs: 3000 });
  if (!got.ok) return { registered: null, message: got.error };
  const source = (got.data.sources ?? []).find(item => isOutSource(item, outDir));
  return source
    ? { registered: true, message: source.enabled === false ? '扫描源已注册但已停用，需在墨库中启用' : '扫描源已注册，采纳后自动入库' }
    : { registered: false, message: '扫描源未注册，采纳时自动注册' };
}

export const mokbSourcePrefix = SOURCE_PREFIX;
export const mokbSourceDirOf = (dataDir: string): string => path.join(dataDir, 'out');
