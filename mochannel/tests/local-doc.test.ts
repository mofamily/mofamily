// 本地文档提取（2026-12-07 新增 PDF / Word 支持）：真实解析器跑真夹具——
// PDF 用程序化构造的合法 xref 夹具；DOCX 用 mammoth 自带的 jszip 现场打包。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { extractLocalDoc } from '../src/core/extract.ts';
import { detectSource } from '../src/core/detect.ts';

const require_ = createRequire(import.meta.url);

/** 构造一份合法的最小 PDF（xref 偏移程序化计算，pdf.js 可解析）。 */
function minimalPdf(lines: string[]): Buffer {
  const content = [`BT`, `/F1 12 Tf`, `72 720 Td`, ...lines.map(line => `(${line.replace(/([()\\])/g, '\\$1')}) Tj T*`), `ET`].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((obj, i) => {
    offsets.push(Buffer.byteLength(body));
    body += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const xrefAt = Buffer.byteLength(body);
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) xref += `${String(offset).padStart(10, '0')} 00000 n \n`;
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(body + xref + trailer, 'latin1');
}

async function writeTemp(name: string, data: Buffer | string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mochannel-extract-'));
  const file = path.join(dir, name);
  await fs.writeFile(file, data);
  return file;
}

test('detect：.pdf 与 .docx 按本地文档识别；旧版 .doc 如实不支持', () => {
  assert.deepEqual(detectSource('C:\\docs\\需求说明.pdf'), { type: 'doc', site: 'local', url: 'C:\\docs\\需求说明.pdf' });
  assert.deepEqual(detectSource('C:\\docs\\需求说明.docx'), { type: 'doc', site: 'local', url: 'C:\\docs\\需求说明.docx' });
  assert.equal(detectSource('C:\\docs\\需求说明.doc'), null);
});

test('PDF：文字层逐页提取并打「页N·行」锚点', async () => {
  // 夹具用 ASCII 文本（PDF 字面量串在 latin1 夹具里无法承载中文；真实中文 PDF 由 pdf.js 按 UTF-16/十六进制串解析，走真实文件测试）
  const file = await writeTemp('spec.pdf', minimalPdf(['Mokb PDF extraction line one.', 'Line two: product document structure.']));
  const result = await extractLocalDoc(file);
  assert.equal(result.via, 'local-pdf');
  const text = result.segments.map(segment => segment.text).join('\n');
  assert.match(text, /Mokb PDF extraction line one/);
  assert.match(text, /Line two: product document structure/);
  assert.ok(result.segments.every(segment => /^页1·行\d+-\d+$/.test(segment.anchor)), `锚点 ${result.segments.map(s => s.anchor).join(',')}`);
});

test('PDF：扫描件（无文字层）如实报错，不假装读出', async () => {
  // 只有空白文本层的 PDF：pagerender 返回空字符串
  const file = await writeTemp('扫描件.pdf', minimalPdf(['']));
  await assert.rejects(extractLocalDoc(file), /没有可提取的文字层/);
});

test('Word .docx：mammoth 抽纯文本并按段落锚点分组；.doc 明确提示不支持', async () => {
  const JSZip = require_('jszip');
  const zip = new JSZip();
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`);
  zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:r><w:t>墨渠 Word 提取测试第一段：来源接入与产物出口。</w:t></w:r></w:p>
<w:p><w:r><w:t>第二段：联网验证与决策门说明。</w:t></w:r></w:p>
</w:body></w:document>`);
  const buffer = (await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' })) as Buffer;
  const file = await writeTemp('会议纪要.docx', buffer);
  const result = await extractLocalDoc(file);
  assert.equal(result.via, 'local-docx');
  const text = result.segments.map(segment => segment.text).join('\n');
  assert.match(text, /墨渠 Word 提取测试第一段/);
  assert.match(text, /联网验证与决策门说明/);
  assert.ok(result.segments.every(segment => /^段\d+-\d+$/.test(segment.anchor)), `锚点 ${result.segments.map(s => s.anchor).join(',')}`);
});

/** 构造扫描版 PDF 夹具：@napi-rs/canvas 画字成 JPEG → 单图像页 PDF（DCTDecode，程序化 xref）。
 * 字面量串只放 ASCII（同 minimalPdf 教训：latin1 夹具不承载中文）。 */
function scannedPdf(lines: string[]): Buffer {
  const require2 = createRequire(import.meta.url);
  const { createCanvas } = require2('@napi-rs/canvas') as { createCanvas: (w: number, h: number) => { width: number; height: number; getContext: (t: '2d') => { fillStyle: string; fillRect: (x: number, y: number, w: number, h: number) => void; font: string; fillText: (s: string, x: number, y: number) => void }; toBuffer: (fmt: 'image/jpeg', q?: number) => Buffer } };
  const canvas = createCanvas(620, 400);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#000000';
  ctx.font = 'bold 24px sans-serif';
  lines.forEach((line, i) => ctx.fillText(line, 40, 60 + i * 50));
  const jpeg = canvas.toBuffer('image/jpeg', 92) as Buffer;
  const content = `q\n${canvas.width} 0 0 ${canvas.height} 0 0 cm\n/Im0 Do\nQ`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${canvas.width} ${canvas.height}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`,
    null, // 4 号 = JPEG 图像流（下面手工拼）
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
  ];
  let full = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(full));
    if (i === 3) {
      full += `4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${canvas.width} /Height ${canvas.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`;
      full += jpeg.toString('latin1');
      full += '\nendstream\nendobj\n';
    } else {
      full += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
    }
  }
  const xrefAt = Buffer.byteLength(full);
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) xref += `${String(offset).padStart(10, '0')} 00000 n \n`;
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(full + xref + trailer, 'latin1');
}

test('PDF：扫描版页面（无文字层）由文字识别读出——渲染 + 注入 OCR + 置信度过滤（via local-pdf-ocr）', async () => {
  const file = await writeTemp('扫描件.pdf', scannedPdf(['SCANNED PAGE ONE', 'Mokb OCR test content']));
  // 假 OCR（不走真实 PaddleOCR）：返回带置信度的行——低置信行应被过滤
  const ocr = async (files: string[]) => files.map(file => ({
    file,
    lines: [
      { text: 'SCANNED PAGE ONE', score: 0.95 },
      { text: 'Mokb OCR test content', score: 0.9 },
      { text: 'noisy low score line', score: 0.3 },
    ],
    error: null,
    duplicateOf: null,
  }));
  const result = await extractLocalDoc(file, 1200, ocr);
  assert.equal(result.via, 'local-pdf-ocr');
  const text = result.segments.map(segment => segment.text).join('\n');
  assert.match(text, /SCANNED PAGE ONE/);
  assert.match(text, /Mokb OCR test content/);
  assert.doesNotMatch(text, /noisy low score line/, '低置信度行不采用');
  assert.ok(result.note?.includes('文字识别'), `note ${result.note}`);
  assert.ok(result.segments.every(segment => /^页1·行\d+-\d+$/.test(segment.anchor)), `锚点 ${result.segments.map(s => s.anchor).join(',')}`);
});

test('PDF：扫描版且未装文字识别工具时如实报错并给出安装提示', async () => {
  const file = await writeTemp('扫描件.pdf', scannedPdf(['SCANNED PAGE ONE']));
  await assert.rejects(extractLocalDoc(file), /没有可提取的文字层/);
  await assert.rejects(extractLocalDoc(file), /PaddleOCR/);
});
