// 墨家族统一图标栅格化管线：SVG -> Chrome headless 512px -> PNG -> 各尺寸资产。
// 仅使用 Node 内置模块，不安装依赖。产品名与浏览器环境变量从 package.json 自动派生，
// 例如 mokb 可用 MOKB_CHROME 指定 Chrome/Edge 可执行文件路径。
import { spawnSync } from 'node:child_process'
import { inflateSync, deflateSync } from 'node:zlib'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const PRODUCT = pkg.name
const CHROME_ENV = `${PRODUCT.toUpperCase()}_CHROME`
const TMP = path.join(os.tmpdir(), `mofamily-${PRODUCT}-icon-${process.pid}.png`)
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), `mofamily-${PRODUCT}-chrome-`))

function findChrome() {
  const candidates = [
    process.env[CHROME_ENV],
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    `${process.env.LOCALAPPDATA || ''}/Google/Chrome/Application/chrome.exe`,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean)
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {
      // 继续查找下一个候选路径
    }
  }
  throw new Error(`未找到 Chrome/Edge，请用 ${CHROME_ENV} 环境变量指定可执行文件路径`)
}

function decodePng(buf) {
  let off = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  const idat = []
  while (off < buf.length) {
    const len = buf.readUInt32BE(off)
    const type = buf.toString('ascii', off + 4, off + 8)
    const data = buf.subarray(off + 8, off + 8 + len)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      interlace = data[12]
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
    off += 12 + len
  }
  if (bitDepth !== 8 || interlace !== 0 || ![2, 6].includes(colorType)) {
    throw new Error(`不支持的 PNG 格式：bit=${bitDepth} color=${colorType} interlace=${interlace}`)
  }
  const raw = inflateSync(Buffer.concat(idat))
  const srcStride = width * (colorType === 6 ? 4 : 3)
  const planar = Buffer.alloc(height * srcStride)
  let pos = 0
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++]
    const prev = y > 0 ? planar.subarray((y - 1) * srcStride, y * srcStride) : null
    const cur = planar.subarray(y * srcStride, (y + 1) * srcStride)
    raw.copy(cur, 0, pos, pos + srcStride)
    pos += srcStride
    for (let x = 0; x < srcStride; x++) {
      const a = x >= srcStride / width ? cur[x - srcStride / width] : 0
      const b = prev ? prev[x] : 0
      const c = prev && x >= srcStride / width ? prev[x - srcStride / width] : 0
      let value = cur[x]
      if (filter === 1) value = (value + a) & 255
      else if (filter === 2) value = (value + b) & 255
      else if (filter === 3) value = (value + ((a + b) >> 1)) & 255
      else if (filter === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a)
        const pb = Math.abs(p - b)
        const pc = Math.abs(p - c)
        value = (value + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255
      } else if (filter !== 0) {
        throw new Error(`未知 PNG 滤波器 ${filter}`)
      }
      cur[x] = value
    }
  }
  const stride = width * 4
  const out = Buffer.alloc(height * stride)
  for (let i = 0; i < width * height; i++) {
    if (colorType === 6) {
      planar.copy(out, i * 4, i * 4, i * 4 + 4)
    } else {
      out[i * 4] = planar[i * 3]
      out[i * 4 + 1] = planar[i * 3 + 1]
      out[i * 4 + 2] = planar[i * 3 + 2]
      out[i * 4 + 3] = 255
    }
  }
  return { width, height, data: out }
}

function downscale(src, target) {
  if (src.width !== src.height) throw new Error(`仅支持正方形缩放：${src.width}x${src.height}`)
  const scale = src.width / target
  const out = Buffer.alloc(target * target * 4)
  for (let ty = 0; ty < target; ty++) {
    for (let tx = 0; tx < target; tx++) {
      const y0 = Math.floor(ty * scale)
      const y1 = Math.min(src.height, Math.ceil((ty + 1) * scale))
      const x0 = Math.floor(tx * scale)
      const x1 = Math.min(src.width, Math.ceil((tx + 1) * scale))
      let r = 0
      let g = 0
      let b = 0
      let alphaSum = 0
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * src.width + x) * 4
          const alpha = src.data[i + 3]
          r += src.data[i] * alpha
          g += src.data[i + 1] * alpha
          b += src.data[i + 2] * alpha
          alphaSum += alpha
        }
      }
      const count = (y1 - y0) * (x1 - x0)
      const j = (ty * target + tx) * 4
      out[j + 3] = Math.round(alphaSum / count)
      if (alphaSum > 0) {
        out[j] = Math.round(r / alphaSum)
        out[j + 1] = Math.round(g / alphaSum)
        out[j + 2] = Math.round(b / alphaSum)
      }
    }
  }
  return { width: target, height: target, data: out }
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

function crc32(buf) {
  let c = -1
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 255] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const typeBuf = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])))
  return Buffer.concat([len, typeBuf, data, crc])
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  }
  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

function shoot(chrome, svgFile, transparent) {
  const args = [
    '--headless',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--force-device-scale-factor=1',
    `--user-data-dir=${PROFILE}`,
  ]
  if (transparent) args.push('--default-background-color=00000000')
  args.push(
    `--screenshot=${TMP.replace(/\\/g, '/')}`,
    '--window-size=512,512',
    pathToFileURL(svgFile).href,
  )
  const result = spawnSync(chrome, args, { stdio: 'pipe', timeout: 30000 })
  if (result.error || result.status !== 0 || !fs.existsSync(TMP)) {
    const detail = result.stderr?.toString().trim() || result.error?.message || `exit=${result.status}`
    throw new Error(`渲染失败：${svgFile}；${detail}`)
  }
  return decodePng(fs.readFileSync(TMP))
}

function opaqueRatio(img) {
  let count = 0
  for (let i = 3; i < img.data.length; i += 4) {
    if (img.data[i] > 32) count++
  }
  return count / (img.width * img.height)
}

function emit(chrome, asset) {
  const raw = shoot(chrome, path.join(ROOT, asset.svg), true)
  if (raw.width !== 512 || raw.height !== 512) {
    throw new Error(`${asset.svg} 渲染尺寸异常 ${raw.width}x${raw.height}`)
  }
  const ratio = opaqueRatio(raw)
  if (ratio < asset.minRatio) {
    throw new Error(`${asset.svg} 渲染内容疑似空白（不透明像素占比 ${(ratio * 100).toFixed(1)}%）`)
  }
  const image = asset.size === 512 ? raw : downscale(raw, asset.size)
  const output = path.join(ROOT, asset.png)
  fs.mkdirSync(path.dirname(output), { recursive: true })
  fs.writeFileSync(output, encodePng(image.width, image.height, image.data))
  console.log(`✓ ${asset.png}  ${image.width}x${image.height}  (${(ratio * 100).toFixed(1)}% 覆盖)`)
}

const ASSETS = [
  { svg: 'resources/icon.svg', png: 'build/icon.png', size: 512, minRatio: 0.5 },
  { svg: 'resources/icon.svg', png: 'build/icon-256.png', size: 256, minRatio: 0.5 },
  // 深色任务栏用的亮色形态（双形态自适应；打包 extraResources 会带上 resources/icon-light.png）
  { svg: 'resources/icon-light.svg', png: 'resources/icon-light.png', size: 512, minRatio: 0.5 },
  { svg: 'resources/tray-icon-day.svg', png: 'resources/tray-day.png', size: 32, minRatio: 0.05 },
  { svg: 'resources/tray-icon-night.svg', png: 'resources/tray-night.png', size: 32, minRatio: 0.05 },
  { svg: 'resources/tray-icon-template.svg', png: 'resources/trayTemplate.png', size: 32, minRatio: 0.05 },
]

try {
  const chrome = findChrome()
  console.log(`${PRODUCT}: ${chrome}`)
  for (const asset of ASSETS) emit(chrome, asset)
  console.log(`${PRODUCT} 图标资产生成完毕`)
} finally {
  fs.rmSync(TMP, { force: true })
  fs.rmSync(PROFILE, { recursive: true, force: true })
}
