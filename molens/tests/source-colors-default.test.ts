import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SOURCE_COLORS, defaultSourceColor, sourceColorVar, resolveColorHex, SOURCE_BADGES,
} from '../src/core/source-colors.ts';

test('默认个性色：25 款已适配来源全覆盖且不落入 colorSlots 持久化', () => {
  assert.equal(Object.keys(DEFAULT_SOURCE_COLORS).length, 25);
  for (const [id, hex] of Object.entries(DEFAULT_SOURCE_COLORS)) {
    assert.match(hex, /^#[0-9a-fA-F]{6}$/, `${id} 默认色为合法 hex`);
    assert.equal(sourceColorVar(id, {}), hex, `${id} 默认展示色`);
    assert.equal(resolveColorHex(id, {}), hex, `${id} 默认取色器回显`);
  }
  assert.equal(defaultSourceColor('chatbox'), '#94A3B8', '未适配来源统一灰');
  assert.equal(sourceColorVar('chatbox', {}), 'var(--viz-series-9)');
});

test('颜色优先级：用户手选 hex > 默认个性色 > 历史自动数字槽位', () => {
  assert.equal(sourceColorVar('workbuddy', { workbuddy: '#123456' }), '#123456');
  assert.equal(resolveColorHex('workbuddy', { workbuddy: '#123456' }, true), '#123456');
  assert.equal(sourceColorVar('workbuddy', { workbuddy: 2 }), '#2E7D6B', '旧数字槽位让位默认个性色');
  assert.equal(resolveColorHex('workbuddy', { workbuddy: 2 }, true), '#2E7D6B');
  assert.equal(sourceColorVar('chatbox', { chatbox: 3 }), 'var(--viz-series-3)', '未适配来源仍尊重数字槽位');
});

test('单字角标：统一取显示名称首字符（同字符由个性色区分）', () => {
  assert.equal(SOURCE_BADGES['codex'], 'C');
  assert.equal(SOURCE_BADGES['atomcode'], 'A');
  assert.equal(SOURCE_BADGES['qoder'], 'Q');
  assert.equal(SOURCE_BADGES['bridge'], '墨');
  assert.equal(SOURCE_BADGES['mofang'], '墨');
  assert.equal(SOURCE_BADGES['xiaohuanxiong'], '商');
  assert.equal(SOURCE_BADGES['lingxi'], 'W');
  assert.equal(SOURCE_BADGES['lingma'], '灵');
  for (const id of Object.keys(DEFAULT_SOURCE_COLORS)) assert.ok(SOURCE_BADGES[id], `${id} 有单字角标`);
});
