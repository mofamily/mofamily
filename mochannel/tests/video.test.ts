import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { clock, cuesToSegments, extractVideo, parseJsonTranscript, parseSrt, parseTranscript, parseVtt, type CommandRunner } from '../src/core/video.ts';
import { bundledPythonEnv, locateOcrPython, locateTool, missingToolHint, runtimePython, toolStatuses } from '../src/core/tools.ts';

async function fixture(t: TestContext): Promise<{ dir: string; env: NodeJS.ProcessEnv }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mochannel-video-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  // 资源目录指向一个不存在的位置：这样测试不会用到开发机上已经生成的工具运行环境，结果不随本机状态变化。
  return { dir, env: { ...process.env, APPDATA: dir, USERPROFILE: dir, MOCHANNEL_DATA_DIR: path.join(dir, 'data'), MOCHANNEL_RESOURCES_DIR: path.join(dir, 'resources') } };
}

const VTT = `WEBVTT\n\n00:00:01.000 --> 00:00:03.500\nHello &amp; <b>world</b>\n\n00:00:04.000 --> 00:00:06.000\n第二句\n`;
const SRT = `1\n00:00:01,000 --> 00:00:03,500\n第一句\n\n2\n00:00:04,000 --> 00:00:06,000\n第二句\n`;

test('字幕解析：VTT/SRT/JSON3 保留真实起止时间并清理标记', () => {
  const vtt = parseVtt(VTT);
  assert.deepEqual(vtt, [{ start: 1, end: 3.5, text: 'Hello & world' }, { start: 4, end: 6, text: '第二句' }]);
  assert.deepEqual(parseSrt(SRT), [{ start: 1, end: 3.5, text: '第一句' }, { start: 4, end: 6, text: '第二句' }]);
  const json3 = parseJsonTranscript(JSON.stringify({ events: [
    { tStart: 1000, dDuration: 2500, segs: [{ utf8: 'JSON3 ' }, { utf8: '文本' }] },
    { tStart: 4000, dDuration: 2000, segs: null },
  ] }));
  assert.deepEqual(json3, [{ start: 1, end: 3.5, text: 'JSON3 文本' }]);
  assert.equal(clock(3723), '1:02:03');
  assert.equal(parseTranscript(VTT, 'x.vtt').length, 2);
});

test('cuesToSegments：按字符合并但时间锚点取首尾真实边界', () => {
  const cues = [{ start: 65, end: 70, text: '一二三四五六' }, { start: 71, end: 80, text: '七八九十一二' }];
  assert.deepEqual(cuesToSegments(cues, 8), [
    { anchor: '1:05–1:10', text: '一二三四五六' },
    { anchor: '1:11–1:20', text: '七八九十一二' },
  ]);
  assert.throws(() => cuesToSegments([]), /没有可用文字/);
});

test('视频：平台字幕优先，未调用 ASR', async t => {
  const { env } = await fixture(t);
  const calls: string[][] = [];
  const runCommand: CommandRunner = async (_command, args) => {
    calls.push(args);
    return JSON.stringify({ title: '平台视频', subtitles: { 'zh-CN': [{ ext: 'vtt', url: 'https://subs.example.com/track.vtt' }] } });
  };
  const fetchImpl = (async (url: string | URL) => {
    assert.equal(String(url), 'https://subs.example.com/track.vtt');
    return new Response(VTT, { status: 200 });
  }) as typeof fetch;
  const result = await extractVideo('https://www.bilibili.com/video/BV1v5TuzJE4v', undefined, { runCommand, fetchImpl }, env);
  assert.equal(result.title, '平台视频');
  assert.equal(result.via, 'platform-subtitle:vtt');
  assert.deepEqual(result.segments[0], { anchor: '0:01–0:06', text: 'Hello & world 第二句' });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes('--skip-download'));
});

test('视频：本地同名旁挂字幕优先且路径含空格也按原 argv 传递', async t => {
  const { dir, env } = await fixture(t);
  const media = path.join(dir, 'my video.mp4');
  await fs.writeFile(media, 'fake-media');
  await fs.writeFile(path.join(dir, 'my video.zh-CN.srt'), SRT);
  const runCommand: CommandRunner = async () => { throw new Error('旁挂字幕存在时不得调用 ASR'); };
  const result = await extractVideo(media, undefined, { runCommand }, env);
  assert.equal(result.via, 'sidecar-subtitle:.srt');
  assert.equal(result.segments[0].anchor, '0:01–0:06');
});

test('视频：无字幕走 ASR，命令替换 input/outputDir 且不重复追加', async t => {
  const { dir, env } = await fixture(t);
  const media = path.join(dir, 'my video.mp3');
  await fs.writeFile(media, 'fake-audio');
  const configured = { ...env, MOCHANNEL_ASR_COMMAND: JSON.stringify(['fake-asr', '{input}', '--output-dir', '{outputDir}']) };
  let command = '';
  let received: string[] = [];
  const runCommand: CommandRunner = async (exe, args) => {
    command = exe;
    received = args;
    assert.equal(args.filter(arg => arg === media).length, 1);
    const outputDir = args[args.indexOf('--output-dir') + 1];
    await fs.writeFile(path.join(outputDir, 'transcript.json'), JSON.stringify({ segments: [{ start: 2, end: 5, text: '本地转写' }] }));
    return '';
  };
  const result = await extractVideo(media, undefined, { runCommand }, configured);
  assert.equal(command, 'fake-asr');
  assert.equal(result.via, 'local-asr');
  assert.deepEqual(result.segments, [{ anchor: '0:02–0:05', text: '本地转写' }]);
  await assert.rejects(fs.access(received[received.indexOf('--output-dir') + 1]), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
});

test('视频：远端无字幕时限制 720p 下载音频并 ASR（有 ffmpeg 时抽成 mp3）', async t => {
  const { dir, env } = await fixture(t);
  // 明确指定 ffmpeg：这一条只验证「有 ffmpeg」的分支，结果不随本机装了什么而变。
  // 转写命令显式指定：这一条只验证下载分支，不随本机有没有 Python 而变。
  const withFfmpeg = { ...env, MOCHANNEL_FFMPEG: path.join(dir, 'ffmpeg.exe'), MOCHANNEL_ASR_COMMAND: JSON.stringify(['fake-asr', '{input}', '--output_dir', '{outputDir}']) };
  const calls: string[][] = [];
  const runCommand: CommandRunner = async (_command, args) => {
    calls.push(args);
    if (args.includes('--dump-single-json')) return JSON.stringify({ title: '无字幕', automatic_captions: {} });
    if (args.includes('-o')) {
      const template = args[args.indexOf('-o') + 1];
      await fs.writeFile(template.replace('%(ext)s', 'mp3'), 'fake-audio');
      return '';
    }
    const outputDir = args[args.indexOf('--output_dir') + 1];
    await fs.writeFile(path.join(outputDir, 'asr.json'), JSON.stringify({ segments: [{ start: 0, end: 2, text: '远端 ASR' }] }));
    return '';
  };
  const result = await extractVideo('https://www.youtube.com/watch?v=abc', undefined, { runCommand }, withFfmpeg);
  assert.equal(result.via, 'local-asr');
  assert.equal(result.segments[0].text, '远端 ASR');
  assert.ok(calls[1].some(arg => arg.includes('height<=720')));
  assert.ok(calls[1].includes('-x'));
  assert.equal(calls.length, 3);
});

test('视频：没有 ffmpeg 时只下载音频流，照常转写', async t => {
  const { env } = await fixture(t);
  // 去掉 PATH 和所有工具指定，模拟一台没有装任何工具的电脑。
  const bare: NodeJS.ProcessEnv = { APPDATA: env.APPDATA, USERPROFILE: env.USERPROFILE, MOCHANNEL_DATA_DIR: env.MOCHANNEL_DATA_DIR, MOCHANNEL_RESOURCES_DIR: env.MOCHANNEL_RESOURCES_DIR, MOCHANNEL_ASR_COMMAND: JSON.stringify(['fake-asr', '{input}', '--output_dir', '{outputDir}']) };
  const calls: string[][] = [];
  let pathOption: string[] | undefined;
  const runCommand: CommandRunner = async (command, args, options) => {
    calls.push(args);
    if (args.includes('--dump-single-json')) return JSON.stringify({ title: '无字幕', automatic_captions: {} });
    if (args.includes('-o')) {
      pathOption = options?.extraPathDirs;
      await fs.writeFile(String(args[args.indexOf('-o') + 1]).replace('%(ext)s', 'webm'), 'fake-audio');
      return '';
    }
    const outputDir = args[args.indexOf('--output_dir') + 1];
    await fs.writeFile(path.join(outputDir, 'asr.json'), JSON.stringify({ segments: [{ start: 0, end: 2, text: '音频流转写' }] }));
    return '';
  };
  const result = await extractVideo('https://www.youtube.com/watch?v=abc', undefined, { runCommand }, bare);
  assert.equal(result.via, 'local-asr');
  assert.equal(result.segments[0].text, '音频流转写');
  assert.equal(calls[1].includes('-x'), false);
  assert.ok(calls[1].includes('ba/bestaudio/best'));
  assert.equal(pathOption, undefined);
});

test('视频：默认转写走墨渠自带脚本，用随包运行环境里的 Python 和模型；没有运行环境时如实报错', async t => {
  const { dir, env } = await fixture(t);
  const media = path.join(dir, 'talk.mp3');
  await fs.writeFile(media, 'fake-audio');
  // 一份假的运行环境：只有 Python 和模型文件的位置是对的，脚本由测试替身执行。
  const runtime = path.join(dir, 'tools-runtime');
  const pythonDir = path.join(runtime, 'python');
  const exe = process.platform === 'win32' ? 'python.exe' : 'python';
  await fs.mkdir(path.join(pythonDir, process.platform === 'win32' ? '' : 'bin'), { recursive: true });
  await fs.writeFile(path.join(pythonDir, process.platform === 'win32' ? '' : 'bin', exe), '');
  const modelDir = path.join(runtime, 'models', 'faster-whisper-small');
  await fs.mkdir(modelDir, { recursive: true });
  await fs.writeFile(path.join(modelDir, 'model.bin'), 'fake-model');
  // 识别脚本在项目的 resources 里；运行环境用上面造的那份。
  const resources = path.resolve(import.meta.dirname, '..', 'resources');
  const withRuntime: NodeJS.ProcessEnv = { ...env, MOCHANNEL_RESOURCES_DIR: resources, MOCHANNEL_TOOLS_DIR: runtime, PYTHONHOME: path.join(dir, '别的Python'), PYTHONPATH: path.join(dir, '别的库') };
  let seen: string[] = [];
  let scriptContent = '';
  let options: { extraEnv?: Record<string, string | null> } = {};
  const runCommand: CommandRunner = async (command, args, runOptions) => {
    assert.equal(command, path.join(pythonDir, process.platform === 'win32' ? '' : 'bin', exe));
    seen = args;
    options = runOptions;
    scriptContent = await fs.readFile(args[0], 'utf8');
    const outputDir = args[args.indexOf('--output_dir') + 1];
    await fs.writeFile(path.join(outputDir, 'talk.json'), JSON.stringify({ segments: [{ start: 0, end: 1, text: '自带脚本转写' }] }));
    return '';
  };
  const result = await extractVideo(media, undefined, { runCommand }, withRuntime);
  assert.equal(result.segments[0].text, '自带脚本转写');
  const python = path.join(pythonDir, process.platform === 'win32' ? '' : 'bin', exe);
  assert.ok(path.basename(seen[0]) === 'transcribe_audio.py' && seen.includes(media) && seen.includes('zh'), '脚本、媒体文件和语言都传给了解释器');
  assert.equal(seen[seen.indexOf('--model_dir') + 1], modelDir, '模型用随包带的那份，不联网下载');
  assert.match(scriptContent, /faster_whisper/);
  // 去掉用户电脑上 Python 的设置，避免干扰运行环境里的 Python；结果里有中文，固定用 UTF-8 输出。
  assert.equal(options.extraEnv?.PYTHONHOME, null);
  assert.equal(options.extraEnv?.PYTHONPATH, null);
  assert.equal(options.extraEnv?.PYTHONUTF8, '1');
  // 只改动这几项，用户电脑上的其他环境设置（如 PATH、代理）原样保留。
  assert.deepEqual(Object.keys(options.extraEnv ?? {}).filter(key => !/^PYTHON/.test(key)), []);
  await assert.rejects(fs.access(seen[0]), (error: NodeJS.ErrnoException) => error.code === 'ENOENT', '用完的脚本副本会删除');
  // 没带默认模型时不会把模型目录传给脚本（由 faster-whisper 按自己的方式处理）。
  await fs.rm(modelDir, { recursive: true, force: true });
  await extractVideo(media, undefined, { runCommand }, withRuntime);
  assert.equal(seen.includes('--model_dir'), false);
  const bare: NodeJS.ProcessEnv = { APPDATA: env.APPDATA, USERPROFILE: env.USERPROFILE, MOCHANNEL_DATA_DIR: env.MOCHANNEL_DATA_DIR, MOCHANNEL_RESOURCES_DIR: path.join(dir, '没有运行环境') };
  await assert.rejects(extractVideo(media, undefined, { runCommand }, bare), /faster-whisper/);
});

test('工具查找：环境变量 → 随安装包带的运行环境；不再从系统里找、也不自动下载', async t => {
  const { dir, env } = await fixture(t);
  const runtime = path.join(dir, '工具 运行环境');
  const runtimeEnv: NodeJS.ProcessEnv = { ...env, MOCHANNEL_TOOLS_DIR: runtime, PATH: path.join(dir, 'on-path'), Path: path.join(dir, 'on-path') };
  const lib = path.join(runtime, 'python', ...(process.platform === 'win32' ? ['Lib', 'site-packages'] : ['lib', 'python3.12', 'site-packages']));
  const exe = process.platform === 'win32' ? '.exe' : '';
  const exists = new Set<string>();
  const has = (file: string): boolean => exists.has(file);
  for (const name of ['yt-dlp', 'ffmpeg', 'faster-whisper', 'paddleocr'] as const) {
    assert.equal(locateTool(name, runtimeEnv, has), null, `${name}：运行环境里没有时返回 null`);
  }
  // 系统里装了 yt-dlp 也不会被用到：墨渠只用随安装包带的，或环境变量指定的。
  exists.add(path.join(dir, 'on-path', `yt-dlp${exe}`));
  assert.equal(locateTool('yt-dlp', runtimeEnv, has), null, '不从系统 PATH 上找');
  const ytDlp = path.join(lib, 'yt_dlp', '__init__.py');
  exists.add(ytDlp);
  assert.equal(locateTool('yt-dlp', runtimeEnv, has), ytDlp, '运行环境里有库就算找到');
  assert.equal(locateTool('yt-dlp', { ...runtimeEnv, MOCHANNEL_YTDLP: 'custom-yt-dlp' }, has), 'custom-yt-dlp', '环境变量优先');
  const ffmpeg = path.join(runtime, 'ffmpeg', `ffmpeg${exe}`);
  exists.add(ffmpeg);
  assert.equal(locateTool('ffmpeg', runtimeEnv, has), ffmpeg);
  // faster-whisper 必须连默认模型一起带上：没有模型，转写时就得联网下载。
  const whisper = path.join(lib, 'faster_whisper', '__init__.py');
  assert.equal(locateTool('faster-whisper', runtimeEnv, has), null, '只有库、没有模型时不算就绪');
  exists.add(whisper);
  assert.equal(locateTool('faster-whisper', runtimeEnv, has), null, '只有库、没有模型时不算就绪');
  const model = path.join(runtime, 'models', 'faster-whisper-small', 'model.bin');
  exists.add(model);
  assert.equal(locateTool('faster-whisper', runtimeEnv, has), whisper);
  const paddle = path.join(lib, 'paddleocr', '__init__.py');
  assert.ok(!has(paddle));
  assert.match(missingToolHint(['paddleocr']), /tools:runtime/, '从源码运行时提示先生成运行环境');
  assert.equal(missingToolHint([]), '');
  const python = path.join(runtime, 'python', ...(process.platform === 'win32' ? [] : ['bin']), process.platform === 'win32' ? 'python.exe' : 'python');
  assert.equal(runtimePython(runtimeEnv, has), null, '没有 Python 时返回 null');
  exists.add(python);
  assert.equal(runtimePython(runtimeEnv, has), python);
  assert.equal(locateOcrPython(runtimeEnv, has), python, '图片识别用运行环境里的 Python');
  const own = path.join(dir, 'beside', 'paddleocr.exe');
  exists.add(own);
  exists.add(path.join(dir, 'beside', 'python.exe'));
  assert.equal(locateOcrPython({ ...runtimeEnv, MOCHANNEL_OCR: own }, has), path.join(dir, 'beside', 'python.exe'), '自己指定了文字识别工具时，用它旁边的 python');
  // 给运行环境里的 Python 的环境设置：去掉会干扰它的几项，固定用 UTF-8 输出。
  const child = bundledPythonEnv();
  assert.equal(child.PYTHONHOME, null);
  assert.equal(child.PYTHONIOENCODING, null);
  assert.equal(child.PYTHONUTF8, '1');
  assert.ok(Object.keys(child).every(key => /^PYTHON/.test(key)), '只包含 Python 相关的设置');
});

test('工具状态：逐个实际检查运行环境里的文件，如实报告是否就绪', async t => {
  const { dir, env } = await fixture(t);
  const runtime = path.join(dir, 'tools-runtime');
  const runtimeEnv: NodeJS.ProcessEnv = { ...env, MOCHANNEL_TOOLS_DIR: runtime };
  const ffmpeg = path.join(runtime, 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  await fs.mkdir(path.dirname(ffmpeg), { recursive: true });
  await fs.writeFile(ffmpeg, '');
  let statuses = await toolStatuses(runtimeEnv);
  assert.deepEqual(statuses.filter(item => item.path).map(item => item.id), ['ffmpeg']);
  assert.equal(statuses.find(item => item.id === 'ffmpeg')?.source, '随安装包');
  assert.equal(statuses.find(item => item.id === 'yt-dlp')?.path, null);
  statuses = await toolStatuses({ ...runtimeEnv, MOCHANNEL_YTDLP: 'custom-yt-dlp' });
  assert.deepEqual(statuses.find(item => item.id === 'yt-dlp' && item.path)?.source, '环境变量');
});

test('视频：平台字幕下载失败时回落本地 ASR', async t => {
  const { dir, env } = await fixture(t);
  const withFfmpeg = { ...env, MOCHANNEL_FFMPEG: path.join(dir, 'ffmpeg.exe'), MOCHANNEL_ASR_COMMAND: JSON.stringify(['fake-asr', '{input}', '--output_dir', '{outputDir}']) };
  const calls: string[][] = [];
  const runCommand: CommandRunner = async (_command, args) => {
    calls.push(args);
    if (args.includes('--dump-single-json')) return JSON.stringify({ title: '字幕失效', subtitles: { 'zh-CN': [{ ext: 'vtt', url: 'https://subs.example.com/broken.vtt' }] } });
    if (args.includes('-o')) {
      const template = args[args.indexOf('-o') + 1];
      await fs.writeFile(template.replace('%(ext)s', 'mp3'), 'fake-audio');
      return '';
    }
    const outputDir = args[args.indexOf('--output_dir') + 1];
    await fs.writeFile(path.join(outputDir, 'asr.json'), JSON.stringify({ segments: [{ start: 3, end: 7, text: 'ASR 兜底' }] }));
    return '';
  };
  const fetchImpl = (async () => new Response('broken', { status: 503 })) as typeof fetch;
  const result = await extractVideo('https://www.bilibili.com/video/BV1v5TuzJE4v', undefined, { runCommand, fetchImpl }, withFfmpeg);
  assert.equal(result.via, 'local-asr');
  assert.deepEqual(result.segments, [{ anchor: '0:03–0:07', text: 'ASR 兜底' }]);
  assert.equal(calls.length, 3);
});

test('视频：缺工具、空转写、非法远端与中止均如实失败', async t => {
  const { dir, env } = await fixture(t);
  const media = path.join(dir, 'demo.mp4');
  await fs.writeFile(media, 'fake');
  // 没有运行环境时如实说明缺哪个工具，不去系统里找，也不自动下载。
  await assert.rejects(extractVideo(media, undefined, { runCommand: async command => { throw new Error(`无法启动 ${command}`); } }, { ...env, MOCHANNEL_TOOLS_DIR: path.join(dir, '没有运行环境') }), /faster-whisper/);
  await assert.rejects(extractVideo('http://127.0.0.1/admin', undefined, { runCommand: async () => '' }, env), /公网/);
  await assert.rejects(extractVideo('file:///etc/passwd', undefined, { runCommand: async () => '' }, env), /公网/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(extractVideo(media, controller.signal, { runCommand: async () => '' }, env), /停止/);
  const empty: CommandRunner = async (_command, args) => {
    const outputDir = args[args.indexOf('--output_dir') + 1];
    await fs.writeFile(path.join(outputDir, 'empty.json'), '{"segments":[]}');
    return '';
  };
  const ownCommand = { ...env, MOCHANNEL_ASR_COMMAND: JSON.stringify(['fake-asr', '{input}', '--output_dir', '{outputDir}']) };
  await assert.rejects(extractVideo(media, undefined, { runCommand: empty }, ownCommand), /没有识别到说话内容/);
  const noProduct: CommandRunner = async () => '';
  await assert.rejects(extractVideo(media, undefined, { runCommand: noProduct }, ownCommand), /没有 JSON 转写产物/);
});
