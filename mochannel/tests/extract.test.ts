import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractWebPage, htmlToSegments } from '../src/core/extract.ts';

const GZH = 'https://mp.weixin.qq.com/s/abcDEF123';

function gzhFetch(html: string): typeof fetch {
  return (async () => new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })) as typeof fetch;
}

test('公众号：微信只返回壳页面（无正文容器）时如实报错并带出标题，不把按钮文字当正文', async () => {
  // 结构取自真实页面：有 og:title 与 msg_title，但没有 id="js_content"，可见文字只有「微信扫一扫可打开此内容」等提示。
  const shell = `<html><head><meta property="og:title" content="AI Agent 的完整架构，建议收藏">
    <script>window.msg_title = window.title = 'AI Agent 的完整架构，建议收藏'; window.appmsg_type = '9';</script></head>
    <body><p class="jump_wx_qrcode_desc">微信扫一扫可打开此内容，<br>使用完整服务</p><span>知道了</span><span>取消</span><span>允许</span></body></html>`;
  await assert.rejects(extractWebPage(GZH, undefined, gzhFetch(shell)), (error: Error) => {
    assert.match(error.message, /微信没有把这篇文章的正文返回给墨渠/);
    assert.match(error.message, /AI Agent 的完整架构，建议收藏/);
    assert.doesNotMatch(error.message, /扫一扫|操作提示/);
    return true;
  });
  const removed = shell.replace('</head>', '<p>该内容已被发布者删除</p></head>');
  await assert.rejects(extractWebPage(GZH, undefined, gzhFetch(removed)), /已被删除或不可查看/);
});

test('公众号图文消息（图片 + 文字）：页面没有正文容器时，从描述字段取文字，并说明图片读不到', async () => {
  // 结构取自真实页面：没有 id="js_content"；文字在 meta description，图片清单在脚本数据里（由浏览器脚本渲染）。
  const page = `<html><head><meta property="og:title" content="AI Agent 的完整架构，建议收藏">
    <meta name="description" content="这是一幅很完整的 AI Agent 的架构图。\\x0a\\x0aTool 工具其实是暴露在外部，供 AI Agent 调用的。\\x0a\\x0a建议大家收藏。"></head>
    <body><p>微信扫一扫可打开此内容</p><script>window.appmsg_type = '9';
    window.cgiDataNew = { picture_page_info_list: [ { cdn_url: 'https://mmbiz.qpic.cn/mmbiz_jpx/a/0?wx_fmt=jpeg', width: '2560' * 1 },
      { cdn_url: 'https://mmbiz.qpic.cn/mmbiz_jpg/b/0?wx_fmt=jpeg' } ] };</script></body></html>`;
  const result = await extractWebPage(GZH, undefined, gzhFetch(page));
  assert.equal(result.title, 'AI Agent 的完整架构，建议收藏');
  assert.deepEqual(result.segments.map(segment => segment.anchor), ['段落#1', '段落#2', '段落#3']);
  assert.match(result.segments[1].text, /Tool 工具其实是暴露在外部/);
  assert.doesNotMatch(result.segments.map(segment => segment.text).join(''), /扫一扫/, '不得混入页面外壳的文字');
  assert.match(result.note ?? '', /含 2 张图片，墨渠读不到图片里的文字/);
});

test('公众号：只有图片、没有文字的图文消息如实报错', async () => {
  const page = `<html><head><meta property="og:title" content="一图读懂"></head><body><script>window.cgiDataNew = { picture_page_info_list: [ { cdn_url: 'https://mmbiz.qpic.cn/a/0?wx_fmt=jpeg' } ] };</script></body></html>`;
  await assert.rejects(extractWebPage(GZH, undefined, gzhFetch(page)), /只有图片，没有文字/);
});

test('公众号：有正文容器时只提取正文区域，标题取 og:title，不带页面外壳文字', async () => {
  const page = `<html><head><title>微信公众平台</title><meta property="og:title" content="向量检索入门"></head>
    <body><div id="js_pc_weapp_code_img">微信扫一扫 使用小程序</div>
    <div class="rich_media_content id="js_content"><p>第一段正文：HNSW 是一种近似最近邻索引。</p><p>第二段正文：它用分层图换取查询速度。</p></div>
    <script>var a = 1;</script><div>分享 留言 收藏 赞</div></body></html>`;
  const result = await extractWebPage(GZH, undefined, gzhFetch(page));
  assert.equal(result.title, '向量检索入门');
  assert.equal(result.segments.length, 1);
  assert.match(result.segments[0].text, /HNSW 是一种近似最近邻索引/);
  assert.doesNotMatch(result.segments[0].text, /扫一扫|分享 留言/);
});

test('公众号：正文只有图片（读不到文字）时如实报错', async () => {
  const page = `<html><head><meta property="og:title" content="一图读懂"></head><body><div id="js_content"><img data-src="https://mmbiz.qpic.cn/a.jpeg"></div></body></html>`;
  await assert.rejects(extractWebPage(GZH, undefined, gzhFetch(page)), /这篇文章的正文是图片/);
});

test('普通网页：只取到几十个字的界面文字时不算取到正文（留给来源获取 agent 再判断）', async () => {
  const fetch = (async () => new Response('<html><head><title>站点</title><meta name="description" content="这篇文章讲的是向量检索的原理与工程实践，包括索引结构、召回率和工程上的注意事项，内容较长，需要登录后才能查看完整的正文内容。"></head><body><span>登录</span><span>注册</span><p>请登录后查看</p></body></html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })) as typeof fetch;
  await assert.rejects(extractWebPage('https://example.com/shell', undefined, fetch), (error: Error) => {
    assert.match(error.message, /只取到 \d+ 字的界面文字，没有取到正文（标题：站点）/);
    return true;
  });
  // 正文足够的页面不受影响
  const body = Array.from({ length: 8 }, (_, i) => `<p>第 ${i + 1} 段正文，讲述向量检索的原理与工程实践中的注意事项。</p>`).join('');
  const normal = await extractWebPage('https://example.com/full', undefined, (async () => new Response(`<html><head><title>正常文章</title></head><body>${body}</body></html>`, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })) as typeof fetch);
  assert.equal(normal.segments.length, 1);
  assert.ok(normal.segments[0].text.length > 200);
});

test('普通网页：标题优先取 og:title，没有时回落到 <title>', () => {
  const og = htmlToSegments('<html><head><title>站点名</title><meta property="og:title" content="文章标题"></head><body><p>正文内容。</p></body></html>');
  assert.equal(og.title, '文章标题');
  assert.equal(htmlToSegments('<html><head><title>站点名</title></head><body><p>正文内容。</p></body></html>').title, '站点名');
});
