// 墨渠用到的外部工具：yt-dlp（取字幕 / 下载）、ffmpeg（抽取音频）、faster-whisper（语音转文字）、PaddleOCR（图片文字识别）。
// 这些都是开源软件，随墨渠的安装包一起提供（scripts/build-tools-runtime.mjs 生成 vendor/tools-runtime，打包时放进安装包），
// 用户不需要另外下载，墨渠运行时也不联网安装。运行环境里带着自己的 Python，不依赖用户电脑上装没装 Python。
// 查找顺序：环境变量指定 → 随安装包带的运行环境。找不到时如实说明缺哪个，不猜测、不悄悄换成别的工具，也不自动下载。

import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export type ToolName = 'yt-dlp' | 'ffmpeg' | 'faster-whisper' | 'paddleocr';
export type ToolSource = '环境变量' | '随安装包';

export type CommandRunner = (command: string, args: string[], options: { signal?: AbortSignal; timeoutMs?: number; extraPathDirs?: string[]; extraEnv?: Record<string, string | null> }) => Promise<string>;

const TOOL_NAMES: Record<ToolName, string> = {
  'yt-dlp': '视频字幕与下载（yt-dlp）',
  ffmpeg: '音频抽取（ffmpeg）',
  'faster-whisper': '语音转文字（faster-whisper）',
  paddleocr: '图片文字识别（PaddleOCR）',
};

/** 环境变量里可以直接指定某个工具（给已经自己装过这些工具的人用）。 */
const TOOL_ENV: Partial<Record<ToolName, string>> = {
  'yt-dlp': 'MOCHANNEL_YTDLP',
  ffmpeg: 'MOCHANNEL_FFMPEG',
  paddleocr: 'MOCHANNEL_OCR',
};

/** 默认的语音转文字模型；运行环境里带着它的模型文件。 */
export const DEFAULT_ASR_MODEL = 'small';

const WINDOWS = process.platform === 'win32';

/**
 * 随程序发布的资源目录（里面有 tools 下的识别脚本）。
 * 从源码运行时在项目的 resources 下；打包后在程序包旁边的 resources 目录（打包后脚本在程序包里，Python 读不到，所以调用方会先复制出来）。
 */
export function resourcesRoot(env: NodeJS.ProcessEnv = process.env): string {
  if (env.MOCHANNEL_RESOURCES_DIR?.trim()) return env.MOCHANNEL_RESOURCES_DIR.trim();
  const packaged = process.resourcesPath ? path.join(process.resourcesPath, 'resources') : '';
  if (packaged && existsSync(path.join(packaged, 'tools'))) return packaged;
  return path.resolve(import.meta.dirname, '..', '..', 'resources');
}

/**
 * 工具运行环境：随安装包带的 Python、开源工具、ffmpeg 和模型。
 * 打包后在程序资源目录下（打包时由 vendor/tools-runtime 原样放入）；从源码运行时在项目的 vendor 下。
 * 可用 MOCHANNEL_TOOLS_DIR 改到别处。
 */
export function runtimeRoot(env: NodeJS.ProcessEnv = process.env): string {
  if (env.MOCHANNEL_TOOLS_DIR?.trim()) return env.MOCHANNEL_TOOLS_DIR.trim();
  const inResources = path.join(resourcesRoot(env), 'tools-runtime');
  // 打包后的程序，或者明确指定了资源目录（自检、测试用）时，只认资源目录下这一处。
  if (env.MOCHANNEL_RESOURCES_DIR?.trim() || runningPackaged()) return inResources;
  const inProject = path.resolve(import.meta.dirname, '..', '..', 'vendor', 'tools-runtime');
  return existsSync(inProject) ? inProject : inResources;
}

/** 运行环境里的 Python。 */
export function runtimePython(env: NodeJS.ProcessEnv = process.env, exists: (file: string) => boolean = existsSync): string | null {
  const file = path.join(runtimeRoot(env), 'python', ...(WINDOWS ? ['python.exe'] : ['bin', 'python']));
  return exists(file) ? file : null;
}

/** 运行环境里放第三方库的目录（Windows 是 Lib，其他系统是 lib/python版本）。 */
function libraryFolders(env: NodeJS.ProcessEnv): string[] {
  const lib = path.join(runtimeRoot(env), 'python', WINDOWS ? 'Lib' : 'lib');
  if (WINDOWS) return [path.join(lib, 'site-packages')];
  try {
    return readdirSync(lib).filter(name => name.startsWith('python')).map(name => path.join(lib, name, 'site-packages'));
  } catch {
    return [];
  }
}

/** 运行环境里的 ffmpeg 的位置（不检查是否存在）。 */
export function ffmpegPath(env: NodeJS.ProcessEnv): string {
  return path.join(runtimeRoot(env), 'ffmpeg', `ffmpeg${WINDOWS ? '.exe' : ''}`);
}

/** 随安装包带的语音模型目录（没有带这个模型时返回 null）。 */
export function bundledAsrModelDir(env: NodeJS.ProcessEnv, model = DEFAULT_ASR_MODEL): string | null {
  const dir = path.join(runtimeRoot(env), 'models', `faster-whisper-${model}`);
  return existsSync(path.join(dir, 'model.bin')) ? dir : null;
}

/** 随安装包带的图片文字识别模型所在的目录（PaddleOCR 到这里的 official_models 下找模型）。 */
export function ocrModelsDir(env: NodeJS.ProcessEnv): string {
  return path.join(runtimeRoot(env), 'models');
}

/**
 * 一个工具在运行环境里必须存在的文件，全部存在才算就绪。
 * faster-whisper 还要带上默认模型的文件：没有模型，转写时就得联网下载，而墨渠不做额外下载。
 */
export function runtimeFiles(name: ToolName, env: NodeJS.ProcessEnv): string[] {
  if (name === 'ffmpeg') return [ffmpegPath(env)];
  const entry = name === 'faster-whisper' ? 'faster_whisper' : name === 'yt-dlp' ? 'yt_dlp' : 'paddleocr';
  const libraries = libraryFolders(env).map(folder => path.join(folder, entry, '__init__.py'));
  if (name !== 'faster-whisper') return libraries;
  return [...libraries, path.join(runtimeRoot(env), 'models', `faster-whisper-${DEFAULT_ASR_MODEL}`, 'model.bin')];
}

function allExist(files: string[], exists: (file: string) => boolean): boolean {
  return files.length > 0 && files.every(file => exists(file));
}

/**
 * 找到一个工具；返回它在运行环境里的位置，找不到返回 null。
 * yt-dlp、faster-whisper、PaddleOCR 是 Python 库，返回的是库目录（由运行环境里的 Python 来调用）。
 * 环境变量指定的路径不检查是否存在：指定错了就直接用它去启动并如实报错，不悄悄换成别的工具。
 */
export function locateTool(name: ToolName, env: NodeJS.ProcessEnv = process.env, exists: (file: string) => boolean = existsSync): string | null {
  const envKey = TOOL_ENV[name];
  const override = envKey ? env[envKey]?.trim() : '';
  if (override) return override;
  const files = runtimeFiles(name, env);
  return allExist(files, exists) ? files[0] : null;
}

export interface ToolStatus {
  id: ToolName;
  /** 给人看的名字。 */
  name: string;
  /** 工具的位置；null 表示没有找到。 */
  path: string | null;
  /** 从哪里找到的。 */
  source: ToolSource | null;
}

/** 各工具的当前状态（界面显示「是否就绪」用）。每次调用都实际检查文件是否存在。 */
export async function toolStatuses(env: NodeJS.ProcessEnv = process.env): Promise<ToolStatus[]> {
  const statuses: ToolStatus[] = [];
  for (const id of Object.keys(TOOL_NAMES) as ToolName[]) {
    const envKey = TOOL_ENV[id];
    const override = envKey ? env[envKey]?.trim() : '';
    let found: { path: string; source: ToolSource } | null = override ? { path: override, source: '环境变量' } : null;
    if (!found) {
      const files = runtimeFiles(id, env);
      const present = await Promise.all(files.map(async file => { try { await fs.access(file); return true; } catch { return false; } }));
      if (present.length && present.every(Boolean)) found = { path: files[0], source: '随安装包' };
    }
    statuses.push({ id, name: TOOL_NAMES[id], path: found?.path ?? null, source: found?.source ?? null });
  }
  return statuses;
}

/**
 * 图片文字识别用的 Python：环境变量指定了 paddleocr 的位置时，用与它旁边的 python；否则用运行环境里的 Python。
 */
export function locateOcrPython(env: NodeJS.ProcessEnv = process.env, exists: (file: string) => boolean = existsSync): string | null {
  const exe = WINDOWS ? 'python.exe' : 'python';
  const paddle = env.MOCHANNEL_OCR?.trim();
  if (paddle) {
    const beside = path.join(path.dirname(paddle), exe);
    if (exists(beside)) return beside;
  }
  return runtimePython(env, exists);
}

/**
 * 运行环境里的 Python 需要的环境设置（交给 runProcess 的 extraEnv）：
 * 去掉用户电脑上 Python 的 PYTHONHOME、PYTHONPATH 等设置，避免干扰；输出里有中文，固定用 UTF-8。
 */
export function bundledPythonEnv(): Record<string, string | null> {
  return { PYTHONHOME: null, PYTHONPATH: null, PYTHONSTARTUP: null, PYTHONUSERBASE: null, PYTHONIOENCODING: null, PYTHONUTF8: '1', PYTHONNOUSERSITE: '1' };
}

/** 是否是打包后的程序（从源码运行时不是）。 */
export function runningPackaged(): boolean {
  return !!process.versions.electron && !process.defaultApp;
}

/** 缺哪些工具时给用户的提示。 */
export function missingToolHint(missing: ToolName[]): string {
  if (!missing.length) return '';
  const list = missing.map(id => TOOL_NAMES[id]).join('、');
  if (runningPackaged()) {
    return `安装包里没有带上：${list}。请重新安装墨渠；如果还是不行，可以把环境变量 MOCHANNEL_YTDLP、MOCHANNEL_FFMPEG、MOCHANNEL_ASR_COMMAND、MOCHANNEL_OCR 指向自己已经装好的工具。`;
  }
  return `工具运行环境里没有：${list}。从源码运行时，请先执行 npm run tools:runtime 生成运行环境；也可以用环境变量 MOCHANNEL_YTDLP、MOCHANNEL_FFMPEG、MOCHANNEL_ASR_COMMAND、MOCHANNEL_OCR 指向自己已经装好的工具。`;
}

/** OCR 脚本的位置：开发时在源码的 resources 下，打包后在程序资源目录下。 */
export function ocrScriptPath(resourcesRoot: string): string {
  return path.join(resourcesRoot, 'tools', 'ocr_images.py');
}

/** 语音转文字脚本的位置（和识别脚本放在同一处）。 */
export function transcribeScriptPath(resourcesRoot: string): string {
  return path.join(resourcesRoot, 'tools', 'transcribe_audio.py');
}

/**
 * 运行一个外部工具，返回标准输出。不经过 shell；支持中止（连同子进程一起结束）与超时。
 * extraPathDirs 临时加进子进程的 PATH。extraEnv 追加或去掉子进程的环境变量（值为 null 表示去掉）。
 * stdin：启动后写给子进程的标准输入并关闭（一次性问答命令行用这种方式收长问题）。cwd：子进程的工作目录。
 * launchHint：启动失败时接在原因后面的操作指引；不传时按「工具没带上」的口径给。
 */
export interface RunProcessOptions {
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  extraPathDirs?: string[];
  extraEnv?: Record<string, string | null>;
  stdin?: string;
  cwd?: string;
  launchHint?: string;
}

export async function runProcess(command: string, args: string[], options: RunProcessOptions = {}): Promise<string> {
  const env = options.env ?? process.env;
  if (options.signal?.aborted) throw new Error('任务已停止');
  return new Promise<string>((resolve, reject) => {
    const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'PATH';
    const childEnv: NodeJS.ProcessEnv = { ...env };
    if (options.extraPathDirs?.length) childEnv[pathKey] = `${options.extraPathDirs.join(path.delimiter)}${path.delimiter}${env[pathKey] ?? ''}`;
    for (const [key, value] of Object.entries(options.extraEnv ?? {})) {
      for (const existing of Object.keys(childEnv)) {
        if (existing.toLowerCase() === key.toLowerCase()) delete childEnv[existing];
      }
      if (value !== null) childEnv[key] = value;
    }
    const child = spawn(command, args, {
      windowsHide: true, stdio: [options.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'], env: childEnv,
      ...(options.cwd ? { cwd: options.cwd } : {}),
    });
    if (options.stdin !== undefined) {
      // 长问题走标准输入；子进程提前退出时写入会报错，结果由下面的 close / error 分支如实给出。
      child.stdin?.on('error', () => {});
      child.stdin?.end(options.stdin);
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const cleanup = (): void => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
    };
    const kill = (): void => {
      if (child.pid && WINDOWS) {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
      } else child.kill();
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const abort = (): void => { kill(); fail(new Error('任务已停止')); };
    const timeoutMs = options.timeoutMs ?? 600_000;
    timer = setTimeout(() => { kill(); fail(new Error(`工具执行超时（${Math.round(timeoutMs / 1000)} 秒）`)); }, timeoutMs);
    options.signal?.addEventListener('abort', abort, { once: true });
    // 按流解码：子进程输出的是 UTF-8，逐块 String(chunk) 会把刚好跨块的多字节字符（中文）拆成替换符。
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout = (stdout + String(chunk)).slice(-4_000_000); });
    child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-1_000_000); });
    child.on('error', error => fail(new Error(`无法启动 ${command}：${error.message}（${options.launchHint ?? `${runningPackaged() ? '请重新安装墨渠' : '请先执行 npm run tools:runtime'}，或用环境变量 MOCHANNEL_YTDLP、MOCHANNEL_ASR_COMMAND、MOCHANNEL_OCR 指定已有工具的路径）`}）`)));
    child.on('close', code => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code === 0) resolve(stdout);
      else reject(new Error(`${path.basename(command)} 退出码 ${code}：${(stderr.trim() || stdout.trim()).slice(-800)}`));
    });
  });
}

/** 临时目录：用完必须删除（调用方放在 finally 里）。 */
export async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}
