import test from 'node:test';
import assert from 'node:assert/strict';
import { fmtTokens, fmtTokensCn, fmtTokensByUnit } from '../src/renderer/src/format.ts';
import { clampTokenNumberUnit, defaultSettings } from '../src/core/settings.ts';

test('Token 中文量级：万/亿/万亿，保留国际单位兜底', () => {
  assert.equal(fmtTokensCn(9999), '9999');
  assert.equal(fmtTokensCn(14_160_666_290), '141.61亿');
  assert.equal(fmtTokensCn(65_875_861), '6587.6万');
  assert.equal(fmtTokensCn(14_818_227_473), '148.18亿');
  assert.equal(fmtTokensCn(1_234_000_000_000), '1.23万亿');
  assert.equal(fmtTokens(14_160_666_290), '14.16B');
  assert.equal(fmtTokens(65_875_861), '65.88M');
});

test('Token 数量单位偏好：默认中文，可按设置切换', () => {
  assert.equal(defaultSettings().tokenNumberUnit, 'cn');
  assert.equal(clampTokenNumberUnit('si'), 'si');
  assert.equal(clampTokenNumberUnit('cn'), 'cn');
  assert.equal(clampTokenNumberUnit(undefined), 'cn');
  assert.equal(fmtTokensByUnit(14_160_666_290, 'cn'), '141.61亿');
  assert.equal(fmtTokensByUnit(14_160_666_290, 'si'), '14.16B');
});
