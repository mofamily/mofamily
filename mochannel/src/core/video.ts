// 视频文本化：平台字幕优先 → 本地同名旁挂字幕 → 本地 ASR 兜底。
// 用到的外部工具（yt-dlp、ffmpeg、faster-whisper）都是开源软件，随墨渠安装包一起提供（位置查找见 tools.ts），缺失时如实报错。
// 所有子进程直接调用，不经过 shell；AbortSignal 贯穿下载、请求与转写。

import fs from 'node:fs/promises';
import path from 'node:path';
import type { ExtractResult, TextSegment } from './extract.ts';
import { assertPublicHttpUrl, fetchPublicHttp } from './url-policy.ts';
import { bundledAsrModelDir, bundledPythonEnv, DEFAULT_ASR_MODEL, locateTool, makeTempDir, missingToolHint, resourcesRoot, runProcess, runtimePython, transcribeScriptPath, type CommandRunner } from './tools.ts';

export type { CommandRunner } from './tools.ts';

export interface TranscriptCue {
  start: number;
  end: number;
  text: string;
}

export interface VideoIo {
  fetchImpl?: typeof fetch;
  runCommand?: CommandRunner;
}

function cleanCueText(text: string): string {
  return text
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

export function clock(seconds: number): string {
  const value = Math.max(0, Math.floor(seconds));
  const h = Math.floor(value / 3600);
  const m = Math.floor((value % 3600) / 60);
  const s = value % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

function cueTime(value: string): number | null {
  const parts = value.trim().replace(',', '.').split(':').map(Number);
  if (parts.some(n => !Number.isFinite(n) || n < 0)) return null;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return null;
}

export function parseVtt(input: string): TranscriptCue[] {
  const lines = input.replace(/^\uFEFF/, '').replace(/\r/g, '').split('\n');
  const cues: TranscriptCue[] = [];
  let start: number | null = null;
  let cueEnd: number | null = null;
  let text: string[] = [];
  const flush = (): void => {
    if (start !== null) {
      const cleaned = cleanCueText(text.join(' '));
      if (cleaned) cues.push({ start, end: cueEnd ?? start, text: cleaned });
    }
    start = null;
    cueEnd = null;
    text = [];
  };
  for (const line of lines) {
    if (line.includes('-->')) {
      flush();
      const match = /(\d[\d:.,]+)\s+-->\s+(\d[\d:.,]+)/.exec(line);
      if (match) {
        start = cueTime(match[1]);
        cueEnd = cueTime(match[2]);
        if (start !== null && cueEnd !== null && cueEnd < start) cueEnd = start;
      }
    } else if (start !== null) {
      if (!line.trim()) flush();
      else if (!/^(WEBVTT|NOTE|STYLE|REGION)/.test(line)) text.push(line);
    }
  }
  flush();
  return cues.map((cue, index) => ({ ...cue, end: cue.end > cue.start ? cue.end : cues[index + 1]?.start ?? cue.start }));
}

export function parseSrt(input: string): TranscriptCue[] {
  return parseVtt(input.replace(/^(\d+)\s*$/gm, ''));
}

export function parseJsonTranscript(input: string): TranscriptCue[] {
  const value = JSON.parse(input) as { segments?: Array<Record<string, unknown>>; events?: Array<Record<string, unknown>>; sentences?: Array<Record<string, unknown>> };
  const raw = value.segments ?? value.events ?? value.sentences ?? [];
  return raw.flatMap(item => {
    const start = Number(item.start ?? item.start_time ?? (Number(item.tStart) || 0) / 1000);
    const end = Number(item.end ?? item.end_time ?? ((Number(item.tStart) || 0) + (Number(item.dDuration) || 0)) / 1000);
    const words = Array.isArray(item.segs)
      ? item.segs.map(segment => String((segment as Record<string, unknown> | null)?.utf8 ?? '')).join('')
      : '';
    const text = cleanCueText(String(item.text ?? item.sentence ?? words));
    if (!text || !Number.isFinite(start) || start < 0) return [];
    return [{ start, end: Number.isFinite(end) && end > start ? end : start, text }];
  });
}

export function parseTranscript(input: string, fileName: string): TranscriptCue[] {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === '.vtt') return parseVtt(input);
  if (ext === '.srt') return parseSrt(input);
  return parseJsonTranscript(input);
}

export function cuesToSegments(cues: TranscriptCue[], maxSegmentChars = 1200): TextSegment[] {
  const segments: TextSegment[] = [];
  let text = '';
  let start = 0;
  let end = 0;
  const flush = (): void => {
    const cleaned = text.trim();
    if (cleaned) segments.push({ anchor: `${clock(start)}–${clock(end)}`, text: cleaned });
    text = '';
  };
  for (const cue of cues) {
    if (!text) start = cue.start;
    const next = text ? `${text} ${cue.text}` : cue.text;
    if (text && next.length > maxSegmentChars) {
      flush();
      start = cue.start;
    }
    text = text ? `${text} ${cue.text}` : cue.text;
    end = cue.end;
  }
  flush();
  if (!segments.length) throw new Error('字幕/转写没有可用文字（可能是纯音乐或空轨道）');
  // L1 修复：截断标注（统一所有提取路径口径）
  const capped = segments.slice(0, 400);
  if (segments.length > 400) capped.push({ anchor: '截断说明', text: `内容已截断：原文 ${segments.length} 段，仅保留前 400 段（LLM 上下文预算）` });
  return capped;
}

async function readLimited(file: string): Promise<string> {
  const stat = await fs.stat(file);
  if (stat.size > 4 * 1024 * 1024) throw new Error('字幕/转写文件超过 4MB，拒绝载入');
  return fs.readFile(file, 'utf8');
}

async function sidecarTranscript(media: string): Promise<{ fileName: string; text: string } | null> {
  const dir = path.dirname(media);
  const base = path.basename(media, path.extname(media));
  const files = (await fs.readdir(dir)).filter(name => name.startsWith(`${base}.`) && /\.(vtt|srt|json3?)$/i.test(name));
  files.sort((a, b) => Number(/zh|cn/i.test(b)) - Number(/zh|cn/i.test(a)) || a.localeCompare(b));
  for (const name of files) {
    try {
      const text = await readLimited(path.join(dir, name));
      if (parseTranscript(text, name).length) return { fileName: name, text };
    } catch { /* 坏字幕不阻断其他媒体字幕或 ASR */ }
  }
  return null;
}

/** 用运行环境里的 Python 时，不让用户电脑上 Python 的设置干扰它。 */
function pythonEnv(env: NodeJS.ProcessEnv, python: boolean): { extraEnv?: Record<string, string | null> } {
  return python ? { extraEnv: bundledPythonEnv() } : {};
}

/**
 * yt-dlp 怎么调用：环境变量指定了可执行文件就直接用它；
 * 否则用运行环境里的 Python 调用随安装包带的 yt-dlp（运行环境里不带命令行入口，见 build-tools-runtime.mjs）。
 */
function ytdlpCommand(env: NodeJS.ProcessEnv): { command: string; prefix: string[]; python: boolean } {
  const configured = env.MOCHANNEL_YTDLP?.trim();
  if (configured) return { command: configured, prefix: [], python: false };
  const python = runtimePython(env);
  return python ? { command: python, prefix: ['-m', 'yt_dlp'], python: true } : { command: 'yt-dlp', prefix: [], python: false };
}

interface SubtitleTrack {
  ext: string;
  url: string;
}

function chooseSubtitle(tracks: Record<string, SubtitleTrack[]> | undefined): SubtitleTrack | null {
  if (!tracks) return null;
  const languages = ['zh-CN', 'zh-Hans', 'zh', 'en', 'en-US', 'en-GB'];
  for (const language of languages) {
    const options = tracks[language] ?? [];
    const track = options.find(item => item.ext === 'vtt') ?? options.find(item => item.ext === 'srt') ?? options[0];
    if (track) return track;
  }
  return null;
}

async function asr(media: string, signal: AbortSignal | undefined, env: NodeJS.ProcessEnv, runCommand: CommandRunner): Promise<{ fileName: string; text: string }> {
  const configured = env.MOCHANNEL_ASR_COMMAND?.trim();
  let command: string;
  let args: string[];
  // 是否用运行环境里的 Python（是的话，去掉用户电脑上 Python 的设置）。
  let bundled = false;
  if (configured) {
    let parsed: unknown;
    try { parsed = JSON.parse(configured); } catch { throw new Error('MOCHANNEL_ASR_COMMAND 必须是 JSON 字符串数组'); }
    if (!Array.isArray(parsed) || !parsed.length || parsed.some(item => typeof item !== 'string')) throw new Error('MOCHANNEL_ASR_COMMAND 必须是 JSON 字符串数组');
    command = String(parsed[0]);
    args = parsed.slice(1).map(String);
  } else if (env.MOCHANNEL_ASR_EXECUTABLE?.trim()) {
    // 用户自己指定的转写命令行工具（旧版 faster-whisper 的命令行用法）。
    command = env.MOCHANNEL_ASR_EXECUTABLE.trim();
    args = ['{input}', '--model', env.MOCHANNEL_ASR_MODEL || 'small', '--language', env.MOCHANNEL_ASR_LANGUAGE || 'zh', '--output_format', 'json', '--output_dir', '{outputDir}'];
  } else {
    // 默认：墨渠自带的转写脚本 + 随安装包带的 faster-whisper 和模型（新版 faster-whisper 已经不带命令行入口）。
    const python = runtimePython(env);
    if (!python) throw new Error('语音转文字需要墨渠自带的语音转文字工具。' + missingToolHint(['faster-whisper']));
    const model = env.MOCHANNEL_ASR_MODEL || DEFAULT_ASR_MODEL;
    command = python;
    bundled = true;
    args = ['{script}', '{input}', '--model', model, '--language', env.MOCHANNEL_ASR_LANGUAGE || 'zh', '--output_dir', '{outputDir}'];
    // 模型随安装包带上，直接从本地读取，不联网下载。指定了别的模型时没有本地副本，由 faster-whisper 自己下载。
    const modelDir = bundledAsrModelDir(env, model);
    if (modelDir) args.push('--model_dir', modelDir);
  }
  const pythonOptions = pythonEnv(env, bundled);
  const temp = await makeTempDir('mochannel-asr-');
  const outputDir = path.join(temp, 'out');
  // 输出目录先建好：和以前一样，转写工具拿到的就是一个已经存在的目录。
  await fs.mkdir(outputDir);
  try {
    // 打包后脚本在程序包里，Python 读不到：先读出来写到临时目录再运行。
    if (args.includes('{script}')) {
      const scriptCopy = path.join(temp, 'transcribe_audio.py');
      await fs.writeFile(scriptCopy, await fs.readFile(transcribeScriptPath(resourcesRoot(env))));
      args = args.map(arg => (arg === '{script}' ? scriptCopy : arg));
    }
    args = args.map(arg => arg.replaceAll('{input}', media).replaceAll('{outputDir}', outputDir));
    if (!args.includes(media)) args.push(media);
    if (!args.some(arg => arg === outputDir || arg.startsWith(`${outputDir}${path.sep}`))) args.push(outputDir);
    await runCommand(command, args, { signal, timeoutMs: Number(env.MOCHANNEL_ASR_TIMEOUT_MS || 3_600_000), ...pythonOptions });
    const files = (await fs.readdir(outputDir)).filter(name => /\.json$/i.test(name));
    for (const name of files) {
      try {
        const text = await readLimited(path.join(outputDir, name));
        if (parseTranscript(text, name).length) return { fileName: name, text };
      } catch { /* 继续尝试其他转写产物 */ }
    }
    if (!files.length) throw new Error('ASR 已完成但没有 JSON 转写产物；请通过 MOCHANNEL_ASR_COMMAND 配置能输出 segments 的工具');
    // 转写工具正常结束、也有结果文件，但一句话都没有：多半是视频里没有说话声（纯音乐、画面文字），或说的不是设定的语种。
    throw new Error(`转写完成，但没有识别到说话内容（这段媒体里可能没有人声，或者说的不是${env.MOCHANNEL_ASR_LANGUAGE || 'zh'}语种的内容）`);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

/** 视频/音频 → 带真实时间锚点的文本段。 */
export async function extractVideo(source: string, signal?: AbortSignal, io: VideoIo = {}, env: NodeJS.ProcessEnv = process.env): Promise<ExtractResult> {
  const fetchImpl = io.fetchImpl ?? globalThis.fetch;
  const runCommand = io.runCommand ?? runProcess;
  const isLocal = !/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(source) || /^[a-z]:[\\/]/i.test(source);
  if (!isLocal) assertPublicHttpUrl(source);
  let media = source;
  let title = path.basename(source, path.extname(source));
  let via = 'local-transcript';
  const temp = await makeTempDir('mochannel-video-');
  try {
    if (signal?.aborted) throw new Error('任务已停止');
    if (!isLocal) {
      // 工具位置：环境变量指定 → 随安装包带的运行环境（见 tools.ts）。
      const ytdlp = ytdlpCommand(env);
      const ffmpeg = locateTool('ffmpeg', env);
      // yt-dlp 只在 PATH 上找 ffmpeg：运行环境里有 ffmpeg 时，把它所在的目录临时加进 yt-dlp 的 PATH。
      const toolPath = { ...(ffmpeg ? { extraPathDirs: [path.dirname(ffmpeg)] } : {}), ...pythonEnv(env, ytdlp.python) };
      const cookieArgs = env.MOCHANNEL_YTDLP_COOKIES ? ['--cookies', env.MOCHANNEL_YTDLP_COOKIES] : [];
      const raw = await runCommand(ytdlp.command, [...ytdlp.prefix, '--no-playlist', '--skip-download', '--dump-single-json', '--no-warnings', ...cookieArgs, source], { signal, timeoutMs: 120_000, ...toolPath });
      let info: { title?: string; subtitles?: Record<string, SubtitleTrack[]>; automatic_captions?: Record<string, SubtitleTrack[]> };
      try { info = JSON.parse(raw) as typeof info; } catch { throw new Error('yt-dlp 未返回合法元数据 JSON'); }
      title = String(info.title ?? title);
      const track = chooseSubtitle(info.subtitles) ?? chooseSubtitle(info.automatic_captions);
      if (track) {
        try {
          const response = await fetchPublicHttp(track.url, { signal: signal ?? AbortSignal.timeout(30_000) }, fetchImpl);
          if (!response.ok) throw new Error(`字幕下载失败：HTTP ${response.status}`);
          const text = await response.text();
          const cues = parseTranscript(text, `subtitle.${track.ext}`);
          if (cues.length) return { title, segments: cuesToSegments(cues), via: `platform-subtitle:${track.ext}` };
        } catch (error) {
          if (signal?.aborted) throw error;
          // 平台字幕失效不等于视频不可用；保留真实来源，继续下载媒体走本地 ASR。
        }
      }
      via = 'local-asr';
      media = path.join(temp, 'media');
      // 有 ffmpeg：抽成 mp3 再转写。没有 ffmpeg：只下载音频流（或单文件格式），转写工具自己解码。
      const downloadArgs = ffmpeg
        ? ['--no-playlist', '-f', 'bv*[height<=720]+ba/b[height<=720]/best', '-x', '--audio-format', 'mp3', '-o', `${media}.%(ext)s`, ...cookieArgs, source]
        : ['--no-playlist', '-f', 'ba/bestaudio/best', '-o', `${media}.%(ext)s`, ...cookieArgs, source];
      await runCommand(ytdlp.command, [...ytdlp.prefix, ...downloadArgs], { signal, timeoutMs: Number(env.MOCHANNEL_VIDEO_TIMEOUT_MS || 1_800_000), ...toolPath });
      const downloaded = (await fs.readdir(temp)).find(name => name.startsWith('media.'));
      if (!downloaded) throw new Error('yt-dlp 未生成媒体文件');
      media = path.join(temp, downloaded);
    } else {
      const stat = await fs.stat(media);
      if (!stat.isFile()) throw new Error('本地媒体路径必须是文件');
    }
    const sidecar = await sidecarTranscript(media);
    if (sidecar) {
      const cues = parseTranscript(sidecar.text, sidecar.fileName);
      return { title, segments: cuesToSegments(cues), via: `sidecar-subtitle:${path.extname(sidecar.fileName)}` };
    }
    if (via !== 'local-asr') via = 'local-asr';
    const transcript = await asr(media, signal, env, runCommand);
    const cues = parseTranscript(transcript.text, transcript.fileName);
    return { title, segments: cuesToSegments(cues), via };
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}
