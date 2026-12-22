import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectSource, isDocExtension, isVideoExtension, LOCAL_FILE_EXTENSIONS } from '../src/core/detect.ts';

test('detect：B 站完整链接 → video/bilibili', () => {
  const r = detectSource('https://www.bilibili.com/video/BV1v5TuzJE4v');
  assert.ok(r);
  assert.equal(r.type, 'video');
  assert.equal(r.site, 'bilibili');
});

test('detect：裸 BV 号 / b23.tv 短链 → video/bilibili（D4 不区分入口形态）', () => {
  const bv = detectSource('BV1v5TuzJE4v');
  assert.ok(bv);
  assert.equal(bv.type, 'video');
  assert.ok(bv.url.startsWith('https://www.bilibili.com/video/BV'));
  const short = detectSource('b23.tv/BV1v5TuzJE4v');
  assert.ok(short);
  assert.equal(short.type, 'video');
  assert.ok(short.url.startsWith('https://b23.tv/'));
});

test('detect：公众号单篇文章链接 → webpage/gzh', () => {
  const r = detectSource('https://mp.weixin.qq.com/s/abcDEF123');
  assert.ok(r);
  assert.equal(r.type, 'webpage');
  assert.equal(r.site, 'gzh');
});

test('detect：视频号链接 → webpage/sph（单独来源，不当普通网页抓取）', () => {
  for (const input of ['https://weixin.qq.com/sph/ApNz7SCNN7', 'https://channels.weixin.qq.com/finder-preview/pages/sph?id=ApNz7SCNN7']) {
    const r = detectSource(input);
    assert.ok(r, input);
    assert.equal(r.type, 'webpage');
    assert.equal(r.site, 'sph');
  }
  // 公众号文章与普通微信页面不受影响
  assert.equal(detectSource('https://mp.weixin.qq.com/s/abcDEF123')?.site, 'gzh');
  assert.equal(detectSource('https://weixin.qq.com/')?.site, 'generic');
  assert.equal(detectSource('https://channels.weixin.qq.com.evil.example/sph/x')?.site, 'generic');
  // 「选择本地文件」的可选扩展名与识别规则同源：视频音频 + 文档（2026-12-07 起含 PDF/Word）
  assert.ok(LOCAL_FILE_EXTENSIONS.includes('mp4') && LOCAL_FILE_EXTENSIONS.includes('md') && LOCAL_FILE_EXTENSIONS.includes('flac'));
  assert.ok(LOCAL_FILE_EXTENSIONS.includes('pdf') && LOCAL_FILE_EXTENSIONS.includes('docx'));
});

test('detect：普通网页 → webpage/generic；本地 md → doc/local', () => {
  const web = detectSource('https://example.com/docs/intro.html');
  assert.ok(web);
  assert.equal(web.type, 'webpage');
  assert.equal(web.site, 'generic');
  const doc = detectSource('G:\\notes\\架构.md');
  assert.ok(doc);
  assert.equal(doc.type, 'doc');
  assert.equal(doc.site, 'local');
});

test('detect：不支持的输入如实返回 null（不猜）', () => {
  assert.equal(detectSource(''), null);
  assert.equal(detectSource('   '), null);
  assert.equal(detectSource('随便一段文字不是链接'), null);
});

test('detect：按主机识别视频，杜绝 bilibili 子串伪造', () => {
  assert.equal(detectSource('https://evilbilibili.com/video/BV1v5TuzJE4v')?.site, 'generic');
  assert.equal(detectSource('https://bilibili.com.evil.example/video/BV1v5TuzJE4v')?.site, 'generic');
  assert.equal(detectSource('https://www.youtube.com/shorts/abc')?.site, 'youtube');
  assert.equal(detectSource('https://youtu.be/abc')?.type, 'video');
});

test('detect：本地媒体/文档扩展名受支持，二进制文档不假装支持', () => {
  for (const file of ['demo.mp4', 'demo.mkv', 'demo.webm', 'demo.mp3', 'demo.flac']) {
    assert.equal(detectSource(`G:\\media\\${file}`)?.type, 'video');
    assert.equal(isVideoExtension(file), true);
  }
  for (const file of ['notes.md', 'notes.txt', 'notes.html', 'notes.yaml', 'notes.pdf', 'notes.docx']) {
    assert.equal(detectSource(file)?.type, 'doc');
    assert.equal(isDocExtension(file), true);
  }
  // 旧版 .doc 二进制格式与未知扩展名如实不支持（不假装支持）
  assert.equal(detectSource('manual.doc'), null);
  assert.equal(detectSource('manual.xlsx'), null);
});

test('detect：非法/私网 URL 不得退化为本地媒体或文档', () => {
  assert.equal(detectSource('http://127.0.0.1/admin.mp4'), null);
  assert.equal(detectSource('https://localhost./notes.md'), null);
  assert.equal(detectSource('file:///tmp/video.mp4'), null);
  assert.equal(detectSource('javascript:alert(1).md'), null);
  assert.equal(detectSource('//example.com/video.mp4'), null);
});
