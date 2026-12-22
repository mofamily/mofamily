// 生成随安装包带的工具运行环境。只在开发机上运行（npm run tools:runtime），用户不需要执行。
//
// 产物是 vendor/tools-runtime，打包时由 electron-builder 原样放进安装包，墨渠运行时直接使用，不联网下载：
//   python\                        官方的嵌入式 Python 3.12（python.org 提供，可整体搬动，不依赖用户电脑上的 Python）
//   python\Lib\site-packages\      resources/tools/requirements.txt 里固定版本的开源工具
//   ffmpeg\ffmpeg.exe              从 imageio-ffmpeg 包里取出
//   models\official_models\        图片文字识别模型（PaddleOCR 用）
//   models\faster-whisper-small\   语音转文字模型
//   licenses\、THIRD-PARTY-NOTICES.txt   第三方软件的许可说明
//   runtime.json                   这套环境的版本记录
//
// 需要一台能联网的开发机，并且上面装有 Python 3.12（只用来把工具装进上面这个目录，它本身不进安装包）。
// 本机已有模型缓存（~/.paddlex、~/.cache/huggingface）时直接复制，没有时联网下载。
// 改动 requirements.txt 或这里的 Python 版本后，请重新生成，并用真实的图片、音频和视频再测一遍墨渠。

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

if (process.platform !== 'win32' || process.arch !== 'x64') {
  console.error('工具运行环境只在 Windows x64 上生成（墨渠的安装包也只发这一种）。');
  process.exit(1);
}

const root = path.resolve(import.meta.dirname, '..');
const target = (process.env.MOCHANNEL_RUNTIME_DIR?.trim() || path.join(root, 'vendor', 'tools-runtime'));
const cacheDir = path.join(root, 'vendor', '.cache');
const requirements = path.join(root, 'resources', 'tools', 'requirements.txt');
const indexUrl = process.env.MOCHANNEL_PIP_INDEX_URL?.trim() || 'https://mirrors.huaweicloud.com/repository/pypi/simple/';

// 官方嵌入式 Python。python.org 上 3.12 系列带嵌入式包的最后一个是 3.12.10。
const PYTHON = {
  version: '3.12.10',
  file: 'python-3.12.10-embed-amd64.zip',
  url: 'https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip',
  // 下载后核对，防止文件不完整或被替换（2026-12-09 从 python.org 下载后记下的值）。
  sha256: '4acbed6dd1c744b0376e3b1cf57ce906f9dc9e95e68824584c8099a63025a3c3',
};

const WHISPER_MODEL = 'faster-whisper-small';

const step = (title) => console.log(`\n== ${title}`);
const sizeMb = (dir) => {
  let total = 0;
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else total += statSync(full).size;
    }
  };
  walk(dir);
  return `${(total / 1024 / 1024).toFixed(0)} MB`;
};

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** 跑一段 Python，返回标准输出；失败时把输出带进错误信息。 */
function runPython(python, args, options = {}) {
  const result = spawnSync(python, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, ...options });
  if (result.status !== 0) {
    throw new Error(`Python 执行失败（退出码 ${result.status}）：\n${(result.stderr || result.stdout || '').trim().slice(-2000)}`);
  }
  return (result.stdout ?? '').trim();
}

// ── 1. 嵌入式 Python ──
async function preparePython() {
  step(`准备嵌入式 Python ${PYTHON.version}`);
  mkdirSync(cacheDir, { recursive: true });
  const zip = path.join(cacheDir, PYTHON.file);
  const valid = () => existsSync(zip) && sha256(zip) === PYTHON.sha256;
  if (!valid()) {
    console.log(`下载 ${PYTHON.url}`);
    const response = await fetch(PYTHON.url);
    if (!response.ok) throw new Error(`下载失败：HTTP ${response.status}`);
    await pipeline(response.body, createWriteStream(zip));
  }
  if (!valid()) throw new Error(`下载的文件与记录的校验值不一致：${zip}\n请删除这个文件后重新运行。`);
  const python = path.join(target, 'python');
  rmSync(python, { recursive: true, force: true });
  mkdirSync(python, { recursive: true });
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${python.replace(/'/g, "''")}' -Force`], { stdio: 'inherit' });
  // 嵌入式 Python 默认只看自己的标准库目录，并且不读环境里的 PYTHON* 设置（用户电脑上的 Python 设置不会干扰它）。
  // 这里加上第三方库的目录，并让它处理其中的 .pth 文件。
  const pth = path.join(python, `python${PYTHON.version.split('.').slice(0, 2).join('')}._pth`);
  writeFileSync(pth, [`python${PYTHON.version.split('.').slice(0, 2).join('')}.zip`, '.', 'Lib\\site-packages', 'import site', ''].join('\n'), 'utf8');
  const sitePackages = path.join(python, 'Lib', 'site-packages');
  rmSync(sitePackages, { recursive: true, force: true });
  mkdirSync(sitePackages, { recursive: true });
  console.log(runPython(path.join(python, 'python.exe'), ['-c', 'import sys; print("Python", sys.version.split()[0])']));
  return { python, sitePackages, executable: path.join(python, 'python.exe') };
}

// ── 2. 安装工具 ──
/** 开发机上的 Python 3.12：只用来把工具装进运行环境。 */
function bootstrapPython() {
  const candidates = [];
  if (process.env.MOCHANNEL_BOOTSTRAP_PYTHON?.trim()) candidates.push({ command: process.env.MOCHANNEL_BOOTSTRAP_PYTHON.trim(), args: [] });
  candidates.push({ command: 'py', args: ['-3.12'] }, { command: 'python', args: [] });
  for (const candidate of candidates) {
    const probed = spawnSync(candidate.command, [...candidate.args, '-c', 'import sys; print("%d.%d" % sys.version_info[:2])'], { encoding: 'utf8', windowsHide: true });
    if (probed.status === 0 && probed.stdout.trim() === '3.12') return { command: candidate.command, args: candidate.args };
  }
  throw new Error('没有找到 Python 3.12。它只在生成运行环境时用到，不会进安装包。请安装 Python 3.12，或用环境变量 MOCHANNEL_BOOTSTRAP_PYTHON 指定它的位置。');
}

function installPackages(sitePackages) {
  step('安装工具（按 resources/tools/requirements.txt 里固定的版本）');
  const boot = bootstrapPython();
  console.log(`使用开发机上的 Python：${boot.command} ${boot.args.join(' ')}`);
  console.log(`下载源：${indexUrl}`);
  runPython(boot.command, [...boot.args, '-m', 'pip', 'install', '--disable-pip-version-check', '--progress-bar', 'off', '--only-binary', 'av', '--compile', '--no-warn-script-location', '--index-url', indexUrl, '--target', sitePackages, '-r', requirements], { stdio: 'inherit' });
  // pip 生成的命令行入口里写死了开发机上 Python 的位置，搬到别的电脑就用不了，所以不带上；墨渠直接用 Python 调用这些工具。
  rmSync(path.join(sitePackages, 'bin'), { recursive: true, force: true });
  rmSync(path.join(sitePackages, 'Scripts'), { recursive: true, force: true });
}

// ── 3. ffmpeg ──
function extractFfmpeg(sitePackages) {
  step('取出 ffmpeg');
  const folder = path.join(sitePackages, 'imageio_ffmpeg', 'binaries');
  const file = readdirSync(folder).find(name => /^ffmpeg.*\.exe$/i.test(name));
  if (!file) throw new Error(`imageio-ffmpeg 包里没有找到 ffmpeg：${folder}`);
  const targetDir = path.join(target, 'ffmpeg');
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });
  copyFileSync(path.join(folder, file), path.join(targetDir, 'ffmpeg.exe'));
  console.log(`${file} → ffmpeg\\ffmpeg.exe`);
}

// ── 4. 模型 ──
/**
 * 逐个文件复制整个目录。
 * 不用 node:fs 的 cpSync：目标路径里有中文时它不报错却什么都不复制（2026-12-09 在 Node 22.23 上实测）。
 */
function copyDir(from, to) {
  rmSync(to, { recursive: true, force: true });
  mkdirSync(to, { recursive: true });
  let files = 0;
  const walk = (source, destination) => {
    for (const entry of readdirSync(source, { withFileTypes: true })) {
      const nextSource = path.join(source, entry.name);
      const nextTarget = path.join(destination, entry.name);
      if (entry.isDirectory()) {
        mkdirSync(nextTarget, { recursive: true });
        walk(nextSource, nextTarget);
      } else {
        copyFileSync(nextSource, nextTarget);
        files++;
      }
    }
  };
  walk(from, to);
  if (!files) throw new Error(`没有从 ${from} 复制出任何文件`);
  return files;
}

function prepareOcrModels(python, models) {
  step('图片文字识别模型');
  const to = path.join(models, 'official_models');
  const cached = path.join(os.homedir(), '.paddlex', 'official_models');
  const cachedModels = existsSync(cached) ? readdirSync(cached, { withFileTypes: true }).filter(entry => entry.isDirectory() && !entry.name.startsWith('.')).map(entry => entry.name) : [];
  if (cachedModels.length) {
    console.log(`从本机缓存复制：${cachedModels.join('、')}`);
    const copied = copyDir(cached, to);
    const missing = cachedModels.filter(name => !existsSync(path.join(to, name)) || !readdirSync(path.join(to, name)).length);
    if (missing.length) throw new Error(`复制后这些模型不完整：${missing.join('、')}`);
    console.log(`已复制 ${copied} 个文件`);
    return cachedModels;
  }
  console.log('本机没有模型缓存，联网下载');
  // 让 PaddleOCR 把模型下载到运行环境里（和墨渠运行时使用的设置一致）。
  runPython(python, ['-c', [
    'import os',
    `os.environ['PADDLE_PDX_CACHE_HOME'] = ${JSON.stringify(models)}`,
    'from paddleocr import PaddleOCR',
    "PaddleOCR(lang='ch', device='cpu', enable_mkldnn=False, text_det_limit_type='max', text_det_limit_side_len=2000)",
  ].join('\n')], { env: { ...process.env, PADDLE_PDX_CACHE_HOME: models }, stdio: 'inherit' });
  return existsSync(to) ? readdirSync(to) : [];
}

function prepareWhisperModel(python, models) {
  step('语音转文字模型');
  const to = path.join(models, WHISPER_MODEL);
  const hub = path.join(os.homedir(), '.cache', 'huggingface', 'hub', `models--Systran--${WHISPER_MODEL}`, 'snapshots');
  const snapshots = existsSync(hub) ? readdirSync(hub, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => path.join(hub, entry.name)) : [];
  let source = snapshots.find(dir => existsSync(path.join(dir, 'model.bin')));
  if (source) {
    console.log(`从本机缓存复制：${source}`);
  } else {
    console.log('本机没有模型缓存，联网下载');
    const temp = path.join(target, '.whisper-download');
    rmSync(temp, { recursive: true, force: true });
    runPython(python, ['-c', [
      'import os, sys',
      "os.environ.setdefault('HF_ENDPOINT', 'https://hf-mirror.com')",
      'from faster_whisper import WhisperModel',
      `WhisperModel('small', device='cpu', compute_type='int8', download_root=sys.argv[1])`,
    ].join('\n'), temp], { env: { ...process.env, HF_ENDPOINT: process.env.HF_ENDPOINT || 'https://hf-mirror.com' }, stdio: 'inherit' });
    const downloaded = path.join(temp, `models--Systran--${WHISPER_MODEL}`, 'snapshots');
    source = existsSync(downloaded) ? readdirSync(downloaded).map(name => path.join(downloaded, name)).find(dir => existsSync(path.join(dir, 'model.bin'))) : undefined;
    rmSync(temp, { recursive: true, force: true });
    if (!source) throw new Error('语音模型下载后没有找到 model.bin');
  }
  const copied = copyDir(source, to);
  const files = readdirSync(to).filter(name => !name.startsWith('.'));
  if (!existsSync(path.join(to, 'model.bin'))) throw new Error(`复制后没有找到模型文件 model.bin：${to}`);
  console.log(`已复制 ${copied} 个文件：${files.join('、')}`);
  return files;
}

// ── 5. 许可说明 ──
function writeNotices(sitePackages) {
  step('第三方软件的许可说明');
  const licenses = path.join(target, 'licenses');
  rmSync(licenses, { recursive: true, force: true });
  mkdirSync(licenses, { recursive: true });
  const packages = [];
  for (const entry of readdirSync(sitePackages, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith('.dist-info')) continue;
    const folder = path.join(sitePackages, entry.name);
    const metadata = readFileSync(path.join(folder, 'METADATA'), 'utf8');
    const field = (name) => metadata.split(/\r?\n/).find(line => line.startsWith(`${name}:`))?.slice(name.length + 1).trim();
    const name = field('Name');
    if (!name) continue;
    packages.push({ name, version: field('Version') ?? '', license: field('License-Expression') || field('License') || '见该软件的说明文件' });
    const targetLicense = path.join(licenses, name);
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (!/^(licen[cs]e|copying|notice)/i.test(entry.name)) continue;
      // 许可说明可能是一个文件，也可能是一个目录（如 licenses\）。
      if (entry.isDirectory()) copyDir(path.join(folder, entry.name), path.join(targetLicense, entry.name));
      else {
        mkdirSync(targetLicense, { recursive: true });
        copyFileSync(path.join(folder, entry.name), path.join(targetLicense, entry.name));
      }
    }
  }
  packages.sort((a, b) => a.name.localeCompare(b.name));
  return packages;
}

// ── 6. 记录 ──
function writeRuntimeJson({ packages, ocrModels, whisperFiles }) {
  const ffmpeg = path.join(target, 'ffmpeg', 'ffmpeg.exe');
  let ffmpegVersion = '';
  try {
    ffmpegVersion = (spawnSync(ffmpeg, ['-version'], { encoding: 'utf8', windowsHide: true }).stdout || '').split(/\r?\n/)[0];
  } catch { /* 取不到版本不影响使用 */ }
  const record = {
    builtAt: new Date().toISOString(),
    python: { version: PYTHON.version, source: PYTHON.url, sha256: PYTHON.sha256 },
    packages,
    ffmpeg: ffmpegVersion,
    models: { ocr: ocrModels, whisper: { name: WHISPER_MODEL, files: whisperFiles } },
  };
  writeFileSync(path.join(target, 'runtime.json'), JSON.stringify(record, null, 2), 'utf8');
  const lines = [
    '墨渠 MoChannel 随安装包带的第三方软件',
    '',
    '这些软件随墨渠一起提供，许可见各软件自己的说明（licenses 目录）。墨渠不修改这些软件。',
    '',
    `Python ${PYTHON.version} —— Python Software Foundation License（https://docs.python.org/3/license.html）`,
    '',
    ...(ffmpegVersion ? [ffmpegVersion, 'ffmpeg 的许可以其自带的说明为准（命令行运行 ffmpeg -L 可查看）。', ''] : []),
    ...packages.flatMap(item => [`${item.name} ${item.version} —— ${item.license}`]),
    '',
    '图片文字识别模型（PaddleOCR 官方模型）：', ...(ocrModels ?? []).map(name => `  ${name}`), '',
    `语音转文字模型：Systran/${WHISPER_MODEL}`,
    '',
  ];
  writeFileSync(path.join(target, 'THIRD-PARTY-NOTICES.txt'), lines.join('\n'), 'utf8');
}

async function main() {
  const started = Date.now();
  console.log(`工具运行环境的位置：${target}`);
  mkdirSync(target, { recursive: true });
  const { sitePackages, executable } = await preparePython();
  installPackages(sitePackages);
  extractFfmpeg(sitePackages);
  const models = path.join(target, 'models');
  mkdirSync(models, { recursive: true });
  const ocrModels = prepareOcrModels(executable, models);
  const whisperFiles = prepareWhisperModel(executable, models);
  const packages = writeNotices(sitePackages);
  writeRuntimeJson({ packages, ocrModels, whisperFiles });
  step('完成');
  for (const name of ['python', 'ffmpeg', 'models', 'licenses']) console.log(`  ${name.padEnd(10)} ${sizeMb(path.join(target, name))}`);
  console.log(`  合计       ${sizeMb(target)}，用时 ${Math.round((Date.now() - started) / 1000)} 秒`);
}

main().catch((error) => {
  console.error(`\n生成失败：${error.message}`);
  process.exit(1);
});
