// 外链与出站 URL 边界：拒绝凭据、环回、私网和非 HTTP(S)。
// 域名必须解析到公网地址，请求固定该地址，重定向逐跳重新校验，避免 DNS 重绑定。

import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import type { LookupAddress } from 'node:dns';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

interface PublicAddress {
  address: string;
  family: number;
}

function publicIpv4(address: string): boolean {
  const [a, b] = address.split('.').map(Number);
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && (b === 0 || b === 168)) return false;
  if (a === 198 && (b === 18 || b === 51)) return false;
  if (a === 203 && b === 0) return false;
  return true;
}

/** IPv6 → 128 位数值；非法或压缩写法重复返回 null（不依赖第三方库）。 */
function ipv6Value(input: string): bigint | null {
  const text = input.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  let body = text;
  let tail: number[] = [];
  const lastColon = text.lastIndexOf(':');
  const last = text.slice(lastColon + 1);
  if (last.includes('.')) {
    if (isIP(last) !== 4) return null;
    const [a, b, c, d] = last.split('.').map(Number);
    tail = [a * 256 + b, c * 256 + d];
    body = text.slice(0, lastColon + 1);
  }
  const halves = body.split('::');
  if (halves.length > 2) return null;
  const words = (part: string): number[] | null => {
    const list = part ? part.split(':') : [];
    if (list.length && list[list.length - 1] === '') list.pop();
    const parsed: number[] = [];
    for (const piece of list) {
      if (!/^[0-9a-f]{1,4}$/.test(piece)) return null;
      parsed.push(parseInt(piece, 16));
    }
    return parsed;
  };
  const head = words(halves[0]);
  const rear = words(halves[1] ?? '');
  if (!head || !rear) return null;
  const missing = 8 - head.length - rear.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  return [...head, ...Array<number>(missing).fill(0), ...rear, ...tail].reduce((value, word) => (value << 16n) | BigInt(word), 0n);
}

function inPrefix(value: bigint, base: string, bits: number): boolean {
  const baseValue = ipv6Value(base);
  if (baseValue === null) return false;
  const shift = BigInt(128 - bits);
  return value >> shift === baseValue >> shift;
}

/**
 * IPv6 是否公网：只认 2000::/3 全球单播，并排除特殊用途段；
 * IPv4 映射 / NAT64 / 6to4 按内嵌的 IPv4 判定。
 */
function publicIpv6(address: string): boolean {
  const value = ipv6Value(address);
  if (value === null) return false;
  const dotted = (ipv4: number): string => [ipv4 >>> 24, (ipv4 >>> 16) & 255, (ipv4 >>> 8) & 255, ipv4 & 255].join('.');
  if (inPrefix(value, '::ffff:0:0', 96) || inPrefix(value, '64:ff9b::', 96)) return publicIpv4(dotted(Number(value & 0xffffffffn)));
  // 6to4 的 IPv4 位于第 16–47 位。
  if (inPrefix(value, '2002::', 16)) return publicIpv4(dotted(Number((value >> 80n) & 0xffffffffn)));
  if (!inPrefix(value, '2000::', 3)) return false;
  for (const [base, bits] of [['2001::', 23], ['2001:db8::', 32], ['3fff::', 20]] as const) {
    if (inPrefix(value, base, bits)) return false;
  }
  return true;
}

function publicAddress(address: string, family: number): boolean {
  const host = address.toLowerCase().replace(/^\[|\]$/g, '');
  const version = isIP(host);
  if (version === 6) return publicIpv6(host);
  if (version !== 4) return false;
  return publicIpv4(host);
}

export function publicHttpUrl(input: string): URL | null {
  try {
    const url = new URL(input);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!host || host === 'localhost' || host.endsWith('.localhost')) return null;
    const version = isIP(host);
    if (version === 6) return null;
    if (version === 4 && !publicAddress(host, 4)) return null;
    return url;
  } catch {
    return null;
  }
}

export function assertPublicHttpUrl(input: string): URL {
  const url = publicHttpUrl(input);
  if (!url) throw new Error('只允许不含凭据的公网 HTTP(S) 链接（禁止本机、私网和其他协议）');
  return url;
}

export async function resolvePublicAddress(
  hostname: string,
  lookup: (name: string) => Promise<LookupAddress[]> = name => dnsLookup(name, { all: true, verbatim: true }),
): Promise<PublicAddress> {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isIP(host)) {
    const family = isIP(host);
    if (!publicAddress(host, family)) throw new Error('目标地址不是公网地址');
    return { address: host, family };
  }
  const addresses = await lookup(host);
  // 任一族的解析结果含非公网地址即整体拒绝（防 DNS 重绑定）；错误里带出实际地址便于定位。
  const blocked = addresses.find(item => !publicAddress(item.address, item.family));
  if (!addresses.length || blocked) {
    throw new Error(`域名解析结果包含非公网地址（${addresses.map(item => item.address).join(', ') || '无解析结果'}），已阻止请求`);
  }
  // 优先 IPv4：只有域名没有 A 记录时才走 IPv6。
  return addresses.find(item => isIP(item.address) === 4) ?? addresses[0];
}

function proxyFor(url: URL, env: NodeJS.ProcessEnv): URL | null {
  const raw = (url.protocol === 'https:' ? env.HTTPS_PROXY || env.https_proxy : env.HTTP_PROXY || env.http_proxy)?.trim();
  if (!raw || raw === 'no') return null;
  try {
    const proxy = new URL(raw);
    if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') return null;
    return proxy;
  } catch {
    return null;
  }
}

function headersOf(headers: HeadersInit | undefined): Record<string, string> {
  const headersObject = headers instanceof Headers ? Object.fromEntries(headers.entries()) : Array.isArray(headers)
    ? Object.fromEntries(headers.map(([key, value]) => [key, value]))
    : { ...(headers ?? {}) };
  return Object.fromEntries(Object.entries(headersObject).map(([key, value]) => [key, String(value)]));
}

function connectProxy(proxy: URL, hostname: string, address: PublicAddress, port: number, signal: AbortSignal): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const authorization = proxy.username || proxy.password
      ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`
      : '';
    // IPv6 字面量在 CONNECT 目标与 Host 头里必须带方括号。
    const authority = `${address.family === 6 ? `[${address.address}]` : address.address}:${port}`;
    const headers: Record<string, string> = { Host: authority };
    if (authorization) headers['Proxy-Authorization'] = authorization;
    const request = (proxy.protocol === 'https:' ? https : http).request(proxy, {
      method: 'CONNECT', path: authority, headers, signal,
    });
    request.once('connect', (response, socket, head) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`代理拒绝连接：HTTP ${response.statusCode}`));
        return;
      }
      if (head.length) socket.unshift(head);
      resolve(tls.connect({ socket, servername: hostname }));
    });
    request.once('error', reject);
    request.end();
  });
}

async function requestOnce(url: URL, init: RequestInit, signal: AbortSignal, env: NodeJS.ProcessEnv): Promise<Response> {
  const address = await resolvePublicAddress(url.hostname);
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  const proxy = proxyFor(url, env);
  const headers: Record<string, string> = { ...headersOf(init.headers), 'accept-encoding': 'identity' };
  const method = init.method ?? 'GET';
  if (proxy && url.protocol === 'https:') {
    const socket = await connectProxy(proxy, url.hostname, address, port, signal);
    return new Promise((resolve, reject) => {
      const request = https.request(url, { createConnection: () => socket, headers, method, signal });
      finishRequest(request, init.body, resolve, reject);
    });
  }
  const options = proxy
    ? { hostname: proxy.hostname, port: proxy.port ? Number(proxy.port) : proxy.protocol === 'https:' ? 443 : 80, path: url.toString() }
    : { hostname: address.address, port };
  if (proxy?.username || proxy?.password) {
    headers['Proxy-Authorization'] = `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`;
  }
  if (!proxy) headers.Host = url.host;
  const request = (url.protocol === 'https:' ? https : http).request(url, {
    ...options, headers, method, signal,
    lookup: (_hostname, _options, callback) => callback(null, address.address, address.family),
  });
  return new Promise((resolve, reject) => finishRequest(request, init.body, resolve, reject));
}

function finishRequest(
  request: http.ClientRequest,
  body: BodyInit | null | undefined,
  resolve: (response: Response) => void,
  reject: (error: unknown) => void,
): void {
  const chunks: Buffer[] = [];
  let size = 0;
  request.once('error', reject);
  request.once('response', response => {
    const tooLarge = Number(response.headers['content-length'] ?? 0) > 4 * 1024 * 1024;
    if (tooLarge) {
      response.destroy();
      reject(new Error('响应超过 4MB，拒绝载入'));
      return;
    }
    response.on('data', chunk => {
      size += chunk.length;
      if (size > 4 * 1024 * 1024) {
        response.destroy(new Error('响应超过 4MB，拒绝载入'));
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    response.once('end', () => resolve(new Response(Buffer.concat(chunks), {
      status: response.statusCode ?? 502,
      headers: Object.entries(response.headers).flatMap(([key, value]): Array<[string, string]> => value === undefined ? [] : [[key, String(value)]]),
    })));
    response.once('error', reject);
  });
  if (body === undefined || body === null) request.end();
  else if (typeof body === 'string' || body instanceof Uint8Array) request.end(body);
  else {
    request.destroy(new Error('公网安全请求仅支持字符串或字节请求体'));
  }
}

/** 公网抓取：默认传输固定 DNS 结果并逐跳复检重定向；注入传输主要供隔离测试。 */
export async function fetchPublicHttp(
  input: string | URL,
  init: RequestInit = {},
  fetchImpl: typeof fetch = globalThis.fetch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Response> {
  return (await fetchPublicHttpTraced(input, init, fetchImpl, env)).response;
}

/** 同 fetchPublicHttp，另外返回跟随重定向后最终停留的地址——调用方据此判断内容实际来自哪个站点。 */
export async function fetchPublicHttpTraced(
  input: string | URL,
  init: RequestInit = {},
  fetchImpl: typeof fetch = globalThis.fetch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ response: Response; finalUrl: URL }> {
  let url = assertPublicHttpUrl(String(input));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('请求超时')), 30_000);
  const abort = (): void => controller.abort(init.signal?.reason);
  if (init.signal?.aborted) abort();
  else init.signal?.addEventListener('abort', abort, { once: true });
  try {
    for (let redirects = 0; redirects <= 5; redirects++) {
      if (controller.signal.aborted) throw controller.signal.reason;
      const response = fetchImpl === globalThis.fetch
        ? await requestOnce(url, { ...init, redirect: 'manual' }, controller.signal, env)
        : await fetchImpl(url, { ...init, redirect: 'manual', signal: controller.signal });
      const location = response.headers.get('location');
      if (![301, 302, 303, 307, 308].includes(response.status) || !location) return { response, finalUrl: url };
      url = assertPublicHttpUrl(new URL(location, url).toString());
      await response.body?.cancel().catch(() => {});
    }
    throw new Error('重定向超过 5 跳，已阻止请求');
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener('abort', abort);
  }
}

/** open-external 白名单：已接入来源、候选官网或已保存验证引用所在主机。 */
export function externalHostAllowed(input: string, allowedHosts: Iterable<string>): boolean {
  const url = publicHttpUrl(input);
  if (!url) return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  for (const raw of allowedHosts) {
    const candidate = raw.trim().toLowerCase().replace(/\.$/, '');
    if (!candidate) continue;
    if (host === candidate || host.endsWith(`.${candidate}`)) return true;
  }
  return false;
}
