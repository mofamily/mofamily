// 墨渠来源识别：按内容类型识别，站点只是适配器实例（D4）。URL 解析后判断主机，杜绝子串伪造。

import path from 'node:path';
import { publicHttpUrl } from './url-policy.ts';

export type SourceType = 'video' | 'webpage' | 'doc';
export interface SourceDetect {
  type: SourceType;
  site: string;
  url: string;
}

const VIDEO_EXTENSIONS = new Set(['.mp4', '.mkv', '.webm', '.mov', '.m4v', '.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg']);
// PDF/Word（2026-12-07 用户要求支持）：文本层 PDF（pdf-parse）与 .docx（mammoth）；旧版 .doc 二进制格式不支持，如实返回 null。
const DOC_EXTENSIONS = new Set(['.md', '.markdown', '.txt', '.html', '.htm', '.json', '.yaml', '.yml', '.pdf', '.docx']);
/** 图片文件：当作本地文档接入，读取图中的文字（需要本机的文字识别工具）。 */
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif']);

/** 视频号（微信 channels）：单独的来源站点，只在微信客户端内可播放。 */
export const SPH_SITE = 'sph';
export const SPH_MESSAGE = '视频号内容只能在微信内播放';

/** 「选择本地文件」入口可选的扩展名（本地视频音频 + 文档），与上面的识别规则同源。 */
export const LOCAL_FILE_EXTENSIONS = [...VIDEO_EXTENSIONS, ...DOC_EXTENSIONS, ...IMAGE_EXTENSIONS].map(ext => ext.slice(1));

function normalize(input: string): string {
  const s = input.trim();
  if (/^BV[\w]{8,}$/i.test(s)) return `https://www.bilibili.com/video/${s}`;
  if (/^av\d+$/i.test(s)) return `https://www.bilibili.com/video/${s.toLowerCase()}`;
  if (/^b23\.tv\//i.test(s)) return `https://${s}`;
  if (/^(www\.)?(youtube\.com|youtu\.be)\//i.test(s)) return `https://${s}`;
  return s;
}

function hostIs(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/** 不支持的输入如实返回 null，不猜测。 */
export function detectSource(input: string): SourceDetect | null {
  if (typeof input !== 'string' || !input.trim()) return null;
  const s = input.trim();
  const urlText = normalize(s);
  const url = publicHttpUrl(urlText);
  if (url) {
    const host = url.hostname.toLowerCase();
    if (hostIs(host, 'bilibili.com') && /^\/video\//i.test(url.pathname)) return { type: 'video', site: 'bilibili', url: urlText };
    if (host === 'b23.tv' && url.pathname.length > 1) return { type: 'video', site: 'bilibili', url: urlText };
    if ((hostIs(host, 'youtube.com') && (url.pathname === '/watch' || /^\/(shorts|embed|live)\//.test(url.pathname))) || host === 'youtu.be') {
      return { type: 'video', site: 'youtube', url: urlText };
    }
    if (host === 'mp.weixin.qq.com' && /^\/s(?:\/|$)/i.test(url.pathname)) return { type: 'webpage', site: 'gzh', url: urlText };
    // 视频号：channels.weixin.qq.com/... 或 weixin.qq.com/sph/...，不是普通网页。
    if (hostIs(host, 'channels.weixin.qq.com') || (host === 'weixin.qq.com' && /^\/sph\//i.test(url.pathname))) return { type: 'webpage', site: SPH_SITE, url: urlText };
    return { type: 'webpage', site: 'generic', url: urlText };
  }
  // 看起来是 URL 但不是允许的公网地址时，绝不能退化成 .mp4/.md 本地路径。
  if (s.startsWith('//') || (/^[a-z][a-z\d+.-]*:/i.test(s) && !/^[a-z]:[\\/]/i.test(s))) return null;
  const ext = path.extname(s).toLowerCase();
  if (VIDEO_EXTENSIONS.has(ext)) return { type: 'video', site: 'local', url: s };
  if (DOC_EXTENSIONS.has(ext) || IMAGE_EXTENSIONS.has(ext)) return { type: 'doc', site: 'local', url: s };
  return null;
}

export function isVideoExtension(file: string): boolean {
  return VIDEO_EXTENSIONS.has(path.extname(file).toLowerCase());
}

export function isDocExtension(file: string): boolean {
  return DOC_EXTENSIONS.has(path.extname(file).toLowerCase());
}
