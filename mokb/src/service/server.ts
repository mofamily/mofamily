// 墨库 service HTTP 服务器（T5.5 交付形态）：127.0.0.1 + Bearer 令牌 + 版本化信封 + 静态托管。
// 家族首个"UI 托管型"端点：API 走 Bearer（与墨镜 /ledger/* 同款纪律），静态资源不设防
// （只是壳 HTML/JS，不含数据；数据全部在 Bearer 后面）。

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { FamilyError, bearerOf, tokenEquals, envelope, familyStatus } from '@mofamily/kernel';
import type { KbStore } from '../core/kb-store.ts';
import { dispatchApi, depositAndIndex, type ScanProgress } from './routes.ts';
import { loadSettings, saveSettings, deleteSource, type SettingsMode } from '../core/settings-io.ts';
import type { KbSettings } from '../core/kb-settings.ts';

export interface ServiceHandle {
  port: number;
  close(): Promise<void>;
}

/** Electron 壳与 HTTP 服务共用同一份设置/扫描状态时注入；缺省走独立 service 的文件设置。 */
export interface ServiceStateAdapter {
  getSettings(): KbSettings;
  saveSettings(next: KbSettings | ((current: KbSettings) => KbSettings)): Promise<KbSettings>;
  deleteSource(prefix: string, mode: SettingsMode): Promise<KbSettings>;
  /** 申请扫描控制器：已有扫描时返回 null（HTTP 409）。 */
  beginScan?(): AbortController | null;
  endScan?(controller: AbortController): void;
  abortScan?(): boolean;
  scanActive?(): boolean;
  /** 转发扫描进度给 Electron 窗口（HTTP 自身仍保留最近一次进度供轮询）。 */
  onScanProgress?(progress: ScanProgress): void;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/** 静态文件：越界防护 + 存在性检查；目录请求归到 index.html。 */
async function serveStatic(staticRoot: string, pathname: string): Promise<{ status: number; body: Buffer; type: string } | null> {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const resolved = path.resolve(staticRoot, rel);
  const root = path.resolve(staticRoot);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null; // 越界
  const stat = await fs.stat(resolved).catch(() => null);
  if (!stat || !stat.isFile()) return null;
  const body = await fs.readFile(resolved);
  return { status: 200, body, type: MIME[path.extname(resolved).toLowerCase()] ?? 'application/octet-stream' };
}

function readBody(req: http.IncomingMessage, maxBytes = 1_000_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new FamilyError('请求体过大', 413, 'payload_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * 启动墨库服务。port 传 0 → 系统分配（测试用）。staticRoot 缺失（壳未构建）时
 * `/` 返回提示 JSON，API 照常可用——service 先行、UI 后装，互不阻塞。
 * V17 多源：settingsFile 指向 kb-settings.json——内存持 sources，settings-set 即写即生效
 * （下一请求新源就位）；MOKB_DOCS_ROOT env 在 readKbSettings 里覆盖默认源 root。
 */
export async function startService(opts: {
  store: KbStore;
  settingsFile: string;
  port: number;
  token: string;
  staticRoot?: string;
  env?: NodeJS.ProcessEnv;
  /** Electron 壳注入：与 IPC 共享内存设置和扫描锁，避免双实例状态互相覆盖。 */
  state?: ServiceStateAdapter;
}): Promise<ServiceHandle> {
  const env = opts.env ?? process.env;
  // V19：settings 入库（kb.db settings 表；json 一次性导入兜底），内存持完整 settings。
  // 壳内托管时使用 IPC 已加载的同一份 settings（不能从同一 db 再加载一份副本）。
  let settings: KbSettings = opts.state ? opts.state.getSettings() : await loadSettings(opts.store, opts.settingsFile, env);
  let scanAbort: AbortController | null = null;
  let scanProgress: ScanProgress | null = null;
  // 独立 service 模式的扫描活动标志：scanProgress 要保留 done 态给 /api/scan-progress 轮询收尾，
  // 不能再拿它判"是否在扫"——否则首次扫描后 health 永远报 scanning:true。
  let scanActive = false;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    try {
      if (url.pathname.startsWith('/api/')) {
        const token = bearerOf(req.headers.authorization);
        if (!token || !tokenEquals(token, opts.token)) {
          throw new FamilyError('令牌缺失或不匹配', 401, 'unauthorized');
        }
        if (url.pathname === '/api/scan-stop') {
          if (req.method !== 'POST') throw new FamilyError('scan-stop 只支持 POST', 405, 'method_not_allowed');
          const aborted = opts.state?.abortScan ? opts.state.abortScan() : scanAbort !== null;
          if (!opts.state?.abortScan) scanAbort?.abort();
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(envelope({ ok: true, aborted })));
          return;
        }
        if (url.pathname === '/api/scan-progress') {
          if (req.method !== 'GET') throw new FamilyError('scan-progress 只支持 GET', 405, 'method_not_allowed');
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(envelope(scanProgress)));
          return;
        }
        // 家族健康检查（内核 contracts.ts 把 /api/health 声明为墨库的健康端点，兄弟产品据此判断墨库是否在线）
        if (url.pathname === '/api/health') {
          if (req.method !== 'GET') throw new FamilyError('health 只支持 GET', 405, 'method_not_allowed');
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(envelope({
            ok: true,
            product: 'mokb',
            sources: settings.sources.length,
            enabledSources: settings.sources.filter(source => source.enabled !== false).length,
            scanning: opts.state?.scanActive ? opts.state.scanActive() : scanActive,
          })));
          return;
        }
        // agent 标注状态卡（2026-12-08 用户定案：无手拨开关——实时探测墨坊在线状态，
        // 只打健康端点不发模型请求；设置页打开时 10s 轮询）
        if (url.pathname === '/api/agent-status') {
          if (req.method !== 'GET') throw new FamilyError('agent-status 只支持 GET', 405, 'method_not_allowed');
          const status = (await familyStatus(['mofang']))[0];
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(envelope({ online: status?.online ?? false, detail: status?.detail ?? '探测失败' })));
          return;
        }
        // 设置端点在 dispatch 外直处理（需要文件 IO + 内存态更新）
        if (url.pathname === '/api/settings-get') {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(envelope({ sources: settings.sources, chunking: settings.chunking, notifyEnabled: settings.notifyEnabled })));
          return;
        }
        if (url.pathname === '/api/settings-set') {
          if (req.method !== 'POST') throw new FamilyError('settings-set 只支持 POST', 405, 'method_not_allowed');
          const raw = await readBody(req);
          const parsed = JSON.parse(raw || '{}') as { sources?: unknown; chunking?: unknown; notifyEnabled?: unknown };
          const saved = opts.state
            ? await opts.state.saveSettings(current => ({
              sources: (Array.isArray(parsed.sources) ? parsed.sources : current.sources) as KbSettings['sources'],
              chunking: (parsed.chunking ?? current.chunking) as KbSettings['chunking'],
              notifyEnabled: (parsed.notifyEnabled ?? current.notifyEnabled) as boolean,
            }))
            : await saveSettings(opts.store, {
              sources: (Array.isArray(parsed.sources) ? parsed.sources : settings.sources) as KbSettings['sources'],
              chunking: (parsed.chunking ?? settings.chunking) as KbSettings['chunking'],
              notifyEnabled: (parsed.notifyEnabled ?? settings.notifyEnabled) as boolean,
            }, env);
          settings = saved;
          await opts.store.recordOp('config', '更新墨库配置（源/分片参数/通知）');
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(envelope({ sources: saved.sources, chunking: saved.chunking, notifyEnabled: saved.notifyEnabled })));
          return;
        }
        // 家族沉淀（V23）：墨忆/墨镜/墨渠把产物（文件）交进墨库的沉淀层 → 分片/索引/版本
        if (url.pathname === '/api/deposit') {
          if (req.method !== 'POST') throw new FamilyError('deposit 只支持 POST', 405, 'method_not_allowed');
          const raw = await readBody(req);
          const parsed = JSON.parse(raw || '{}') as { product?: unknown; files?: unknown; title?: unknown; note?: unknown };
          const outcome = await depositAndIndex(opts.store, settings, {
            product: typeof parsed.product === 'string' ? parsed.product : '',
            files: Array.isArray(parsed.files) ? parsed.files.filter((v): v is string => typeof v === 'string') : [],
            title: typeof parsed.title === 'string' ? parsed.title : undefined,
            note: typeof parsed.note === 'string' ? parsed.note : undefined,
          }, {
            env,
            save: opts.state
              ? (next) => opts.state!.saveSettings(() => next)
              : undefined,
          });
          settings = { ...settings, sources: outcome.sources };
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(envelope(outcome)));
          return;
        }
        // 删除源三选（V19，用户裁决）：disable=停用 / keep-data=删配置留数据 / purge=删配置清数据
        if (url.pathname === '/api/source-delete') {
          if (req.method !== 'POST') throw new FamilyError('source-delete 只支持 POST', 405, 'method_not_allowed');
          const raw = await readBody(req);
          const parsed = JSON.parse(raw || '{}') as { prefix?: unknown; mode?: unknown };
          // prefix='' 合法（默认源无前缀）——只拒绝未传
          const prefix = typeof parsed.prefix === 'string' ? parsed.prefix.trim() : null;
          const mode = (parsed.mode === 'purge' || parsed.mode === 'keep-data' ? parsed.mode : 'disable') as SettingsMode;
          if (prefix === null) throw new FamilyError('prefix 必传', 400, 'invalid_request');
          const saved = opts.state
            ? await opts.state.deleteSource(prefix, mode)
            : await deleteSource(opts.store, settings, prefix, mode, env);
          settings = saved;
          await opts.store.recordOp('source', `删除源「${prefix}」（${mode}）`);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(envelope({ sources: saved.sources, chunking: saved.chunking, notifyEnabled: saved.notifyEnabled })));
          return;
        }
        let body: Record<string, unknown> | undefined;
        if (req.method === 'POST') {
          const raw = await readBody(req);
          if (raw.trim()) {
            const parsed = JSON.parse(raw) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
          }
        }
        const isScan = url.pathname === '/api/scan';
        if (isScan && (opts.state?.scanActive ? opts.state.scanActive() : scanAbort !== null)) {
          throw new FamilyError('已有扫描在进行——请先停止或等待完成', 409, 'scan_in_progress');
        }
        const controller = isScan ? (opts.state?.beginScan ? opts.state.beginScan() : new AbortController()) : null;
        if (isScan && !controller) throw new FamilyError('已有扫描在进行——请先停止或等待完成', 409, 'scan_in_progress');
        if (controller && !opts.state?.beginScan) {
          scanAbort = controller;
          scanProgress = null;
          scanActive = true;
        } else if (controller) {
          scanProgress = null;
        }
        let payload: unknown;
        try {
          payload = await dispatchApi({
            store: opts.store, sources: settings.sources, chunking: settings.chunking,
            method: req.method ?? 'GET', pathname: url.pathname,
            searchParams: url.searchParams, body,
            signal: controller?.signal,
            onProgress: controller ? p => {
              scanProgress = p;
              opts.state?.onScanProgress?.(p);
            } : undefined,
          });
        } finally {
          if (controller) {
            if (opts.state?.endScan) opts.state.endScan(controller);
            else { scanAbort = null; scanActive = false; }
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(envelope(payload)));
        return;
      }
      // 静态托管（壳 UI；未构建 → 提示 JSON）
      if (req.method !== 'GET') throw new FamilyError('只支持 GET', 405, 'method_not_allowed');
      const staticRoot = opts.staticRoot;
      const file = staticRoot ? await serveStatic(staticRoot, url.pathname) : null;
      if (!file) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(envelope({
          service: 'mokb', ui: false,
          hint: '墨库服务已就绪；renderer 未构建——在 mokb 目录执行 npm run build 后重启服务即可托管 UI',
        })));
        return;
      }
      res.writeHead(file.status, { 'Content-Type': file.type });
      res.end(file.body);
    } catch (error) {
      const family = error instanceof FamilyError ? (error as FamilyError & { status: number; code: string }) : null;
      const status = family?.status ?? 500;
      const code = family?.code ?? 'internal';
      const message = family?.message ?? '内部错误';
      if (!res.headersSent) {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(envelope({ error: { code, message } })));
      } else {
        res.end();
      }
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : opts.port;
      resolve({
        port,
        close: () => new Promise<void>((resolveClose) => { server.close(() => resolveClose()); }),
      });
    });
  });
}
