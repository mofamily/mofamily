// V17 扫描源配置测试：normalize（脏输入回落/多源 prefix 规则/env 覆盖）+ sourceOfDoc 归属。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeKbSettings, sourceOfDoc, type KbSettings } from '../src/core/kb-settings.ts';

test('normalize：空输入 → 默认单源（MOKB_DOCS_ROOT 可覆盖 root）', () => {
  const plain = normalizeKbSettings({});
  assert.equal(plain.sources.length, 1);
  assert.equal(plain.sources[0].prefix, '', '默认源无前缀（存量兼容）');
  assert.equal(plain.sources[0].enabled, true);
  assert.ok(plain.sources[0].ignores.length > 0);
  const overridden = normalizeKbSettings({}, { MOKB_DOCS_ROOT: 'D:\\my-docs' });
  assert.equal(overridden.sources[0].root, 'D:\\my-docs', 'env 覆盖默认源 root');
});

test('normalize：多源——首源 prefix 恒空，追加源 prefix 缺省取 name', () => {
  const settings = normalizeKbSettings({
    sources: [
      { name: '家族文档站', root: 'G:\\docs', ignores: '.git, node_modules' },
      { name: '墨坊工程', root: 'G:\\mofang\\docs', enabled: false },
    ],
  });
  assert.equal(settings.sources.length, 2);
  assert.equal(settings.sources[0].prefix, '');
  assert.equal(settings.sources[1].prefix, '墨坊工程', '追加源 prefix 缺省取 name');
  assert.equal(settings.sources[1].enabled, false);
  assert.deepEqual(settings.sources[0].ignores, ['.git', 'node_modules'], '逗号分隔串拆分');
});

test('normalize：显式 prefix 保留（追加源）；非法源丢弃；relative root 丢弃', () => {
  const settings = normalizeKbSettings({
    sources: [
      { name: 'docs', root: 'G:\\docs' },
      { name: 'a', root: 'G:\\a', prefix: 'custom-pfx' },
      { name: 'bad1', root: '' },
      { name: 'bad2', root: 'relative/path' },
      '不是对象',
    ],
  });
  assert.equal(settings.sources.length, 2, '缺 root/相对路径源丢弃');
  assert.equal(settings.sources[1].prefix, 'custom-pfx', '追加源显式 prefix 保留');
});

test('normalize：prefix 非法字符回落 name；默认源列表全空 → 兜底单源', () => {
  const settings = normalizeKbSettings({ sources: [{ name: 'docs', root: 'G:\\docs' }, { name: 'ok-src', root: 'G:\\ok', prefix: 'bad:pfx\\x' }] });
  assert.equal(settings.sources[1].prefix, 'ok-src', '含路径分隔符的 prefix 回落 name');
  const none = normalizeKbSettings({ sources: [{ root: '' }] });
  assert.equal(none.sources.length, 1, '全无效 → 默认源兜底');
});

test('normalize：分片配置——默认值/格式归一/md 恒开/参数钳制/旧行数迁移（V19）', () => {
  // 缺省 → DEFAULT_CHUNKING（md+txt / 2000 字符 / 重叠 200 / 最小 100 / 6 级）
  const plain = normalizeKbSettings({});
  assert.deepEqual(plain.chunking.extensions, ['.md', '.txt']);
  assert.equal(plain.chunking.maxChunkChars, 2000);
  assert.equal(plain.chunking.overlapChars, 200);
  assert.equal(plain.chunking.minChunkChars, 100);
  assert.equal(plain.chunking.headingLevel, 6);
  assert.equal(plain.notifyEnabled, true, '通知开关默认开');
  // agent 标注（2026-12-08 用户定案）已无配置项：墨坊在线状态驱动，不落 settings
  // 扩展名归一：小写/自动补点/去重；.md 恒排首位
  const merged = normalizeKbSettings({ chunking: { extensions: ['JSON', '.py', '.py', 'MD'] } });
  assert.deepEqual(merged.chunking.extensions, ['.md', '.json', '.py']);
  // 参数钳制：越界回落默认
  const clamped = normalizeKbSettings({ chunking: { maxChunkChars: -5, headingLevel: 9 } });
  assert.equal(clamped.chunking.maxChunkChars, 2000);
  assert.equal(clamped.chunking.headingLevel, 6);
  // 合法区间保留
  const kept = normalizeKbSettings({ chunking: { extensions: ['.md', '.txt'], maxChunkChars: 4000, overlapChars: 0, minChunkChars: 50, headingLevel: 2 } });
  assert.equal(kept.chunking.maxChunkChars, 4000);
  assert.equal(kept.chunking.overlapChars, 0);
  assert.equal(kept.chunking.minChunkChars, 50);
  // 旧 maxChunkLines（V18 行数）迁移：行×40 → 字符
  const legacy = normalizeKbSettings({ chunking: { maxChunkLines: 80 } });
  assert.equal(legacy.chunking.maxChunkChars, 3200);
  // notifyEnabled 归一
  assert.equal(normalizeKbSettings({ notifyEnabled: false }).notifyEnabled, false);
});

test('normalize：源类型（dir/file）+ 源级分片覆盖——只收已知键/缺省继承全局（V19）', () => {
  const s = normalizeKbSettings({ sources: [{ name: 'x', root: 'G:\\x', chunking: { maxChunkChars: 5000, junkKey: 1 } }] });
  assert.equal(s.sources[0].type, 'dir', 'type 缺省 = dir');
  assert.equal(s.sources[0].chunking?.maxChunkChars, 5000, '覆盖生效');
  assert.equal(s.sources[0].chunking?.overlapChars, undefined, '未给的键不覆盖（继承全局）');
  const f = normalizeKbSettings({ sources: [{ name: 'note', root: 'D:\\notes\\a.md', type: 'file' }] });
  assert.equal(f.sources[0].type, 'file', '单文件源');
  assert.equal(f.sources[0].chunking, undefined, '未给覆盖 → undefined');
});

test('sourceOfDoc：显式前缀最长匹配 + 默认源兜底（未知第一段落默认源——目录名与前缀不可区分）', () => {
  const sources: KbSettings['sources'] = [
    { name: 'docs', root: 'G:\\docs', ignores: [], enabled: true, prefix: '' },
    { name: 'mofang', root: 'G:\\mofang', ignores: [], enabled: true, prefix: 'mofang' },
    { name: 'mofang-x', root: 'G:\\mofang-x', ignores: [], enabled: true, prefix: 'mofang-x' },
  ];
  assert.equal(sourceOfDoc('molens/墨镜.md', sources)!.name, 'docs', '无前缀 → 默认源');
  assert.equal(sourceOfDoc('mofang/guide/墨坊.md', sources)!.name, 'mofang');
  assert.equal(sourceOfDoc('mofang-x/README.md', sources)!.name, 'mofang-x', '前缀最长匹配（mofang-x 胜 mofang）');
  assert.equal(sourceOfDoc('ghost/x.md', sources)!.name, 'docs', '未知前缀落默认源（第一段目录名与 prefix 不可区分；open 时文件不存在自然失败）');
  const noDefault = sources.filter(s => s.prefix !== '');
  assert.equal(sourceOfDoc('molens/x.md', noDefault), null, '无默认源且无匹配前缀 → null');
});

test('normalize：prefix 是持久化身份——删掉默认源后其余源保留各自前缀，不再被静默提成无前缀', () => {
  // 用户在数据源页删掉默认源（keep-data/purge 都一样），保存后的配置只剩带前缀的源
  const afterDelete = normalizeKbSettings({
    sources: [
      { name: 'moforge', root: 'G:\\moforge\\docs', prefix: 'moforge' },
      { name: 'mochannel', root: 'G:\\out\\mochannel', prefix: 'mochannel' },
    ],
  });
  assert.deepEqual(afterDelete.sources.map(s => s.prefix), ['moforge', 'mochannel'], '已保存的前缀原样保留');
  // 再序列化 → 再加载（设置页保存链路）也不变
  const reloaded = normalizeKbSettings(JSON.parse(JSON.stringify(afterDelete)));
  assert.deepEqual(reloaded.sources.map(s => s.prefix), ['moforge', 'mochannel']);
});

test('normalize：默认源只能有一个——两个显式空前缀时第二个回落 name；旧配置（无 prefix 字段）首源仍兼容为空', () => {
  const dupEmpty = normalizeKbSettings({
    sources: [
      { name: 'docs', root: 'G:\\docs', prefix: '' },
      { name: 'notes', root: 'G:\\notes', prefix: '' },
    ],
  });
  assert.equal(dupEmpty.sources[0].prefix, '');
  assert.equal(dupEmpty.sources[1].prefix, 'notes', '第二个空前缀回落 name，避免两个源的 doc_path 前缀相撞');
  const legacy = normalizeKbSettings({ sources: [{ name: 'docs', root: 'G:\\docs' }, { name: 'notes', root: 'G:\\notes' }] });
  assert.equal(legacy.sources[0].prefix, '', '旧配置没有 prefix 字段：首源仍为默认源');
  assert.equal(legacy.sources[1].prefix, 'notes');
});
