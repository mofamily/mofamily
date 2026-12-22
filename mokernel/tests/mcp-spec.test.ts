// 墨家族 MCP 接入规范里的常量与校验函数（mcp-spec.ts）。

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MOFAMILY_AGENT_INFO_TOOL, MOFAMILY_AGENT_RUN_TOOL, MOFAMILY_AGENT_STEPS, MOFAMILY_MCP_PROTOCOL_VERSION, MOFAMILY_MCP_REQUIRED_METHODS,
  isMofamilyAgentRunInput, isMofamilyAgentStep, mofamilyToolName, parseMofamilyAgentInfo, parseMofamilyAgentRunResult, splitMofamilyToolName,
} from '../src/agent/mcp-spec.ts';

test('MCP 规范：两个标准工具的名称、协议版本、必须实现的方法是固定的', () => {
  assert.equal(MOFAMILY_AGENT_INFO_TOOL, 'mofamily_agent_info');
  assert.equal(MOFAMILY_AGENT_RUN_TOOL, 'mofamily_agent_run');
  assert.equal(MOFAMILY_MCP_PROTOCOL_VERSION, '2025-06-18');
  assert.deepEqual([...MOFAMILY_MCP_REQUIRED_METHODS], ['initialize', 'tools/list', 'tools/call']);
  assert.deepEqual([...MOFAMILY_AGENT_STEPS], ['analyze', 'verify', 'source', 'refine', 'chunk']);
});

test('MCP 规范：产品工具名是 <产品>.<工具>，能拼也能拆', () => {
  assert.equal(mofamilyToolName('mochannel', 'agent_tasks'), 'mochannel.agent_tasks');
  assert.deepEqual(splitMofamilyToolName('mochannel.agent_tasks'), { product: 'mochannel', tool: 'agent_tasks' });
  assert.deepEqual(splitMofamilyToolName('momemo.memory_search.extra'), { product: 'momemo', tool: 'memory_search.extra' });
  for (const bad of ['', '.', 'mochannel', '.tool', 'mochannel.']) assert.equal(splitMofamilyToolName(bad), null, bad);
});

test('MCP 规范：步骤只认五种', () => {
  for (const step of MOFAMILY_AGENT_STEPS) assert.ok(isMofamilyAgentStep(step), step);
  for (const bad of ['think', '', 'ANALYZE', 1, null, undefined]) assert.equal(isMofamilyAgentStep(bad), false, String(bad));
});

test('MCP 规范：读出 agent 报上来的能力，重复的步骤只留一个，可有可无的字段不对时丢掉', () => {
  assert.deepEqual(
    parseMofamilyAgentInfo({ name: ' 某某 agent ', version: '1.2.0', steps: ['analyze', 'verify', 'analyze'], models: ['a', 3], notes: '仅供测试' }),
    { name: '某某 agent', version: '1.2.0', steps: ['analyze', 'verify'], notes: '仅供测试' },
  );
  assert.deepEqual(
    parseMofamilyAgentInfo({ name: 'x', version: '0', steps: ['source'], models: ['m1'] }),
    { name: 'x', version: '0', steps: ['source'], models: ['m1'] },
  );
});

test('MCP 规范：能力说明不合格时返回 null', () => {
  const good = { name: 'x', version: '1', steps: ['analyze'] };
  assert.equal(parseMofamilyAgentInfo(null), null);
  assert.equal(parseMofamilyAgentInfo([]), null);
  assert.equal(parseMofamilyAgentInfo({ ...good, name: '  ' }), null, '名字不能是空的');
  assert.equal(parseMofamilyAgentInfo({ ...good, version: 1 }), null);
  assert.equal(parseMofamilyAgentInfo({ ...good, steps: [] }), null, '至少要能做一步');
  assert.equal(parseMofamilyAgentInfo({ ...good, steps: ['analyze', 'think'] }), null, '不认识的步骤整体不算');
  assert.equal(parseMofamilyAgentInfo({ ...good, steps: 'analyze' }), null);
});

test('MCP 规范：读出一次回答；内容为空或结构不对时返回 null', () => {
  assert.deepEqual(parseMofamilyAgentRunResult({ content: ' 回答 ', model: '某模型' }), { content: ' 回答 ', model: '某模型' });
  assert.deepEqual(parseMofamilyAgentRunResult({ content: '回答', model: '' }), { content: '回答' });
  assert.equal(parseMofamilyAgentRunResult({ content: '   ' }), null);
  assert.equal(parseMofamilyAgentRunResult({ content: 1 }), null);
  assert.equal(parseMofamilyAgentRunResult('回答'), null);
});

test('MCP 规范：校验一次请求的入参', () => {
  const good = { request: { step: 'analyze', skill: { id: 'mochannel.screen', version: '1.0.0' }, messages: [{ role: 'system', content: '说明' }, { role: 'user', content: '内容' }] } };
  assert.ok(isMofamilyAgentRunInput(good));
  assert.ok(isMofamilyAgentRunInput({ ...good, request: { ...good.request, temperature: 0.2 }, timeout_ms: 30000 }));
  const wrong = (value: unknown) => assert.equal(isMofamilyAgentRunInput(value), false);
  wrong(null);
  wrong({});
  wrong({ request: { ...good.request, step: 'think' } });
  wrong({ request: { ...good.request, skill: { id: 'x' } } });
  wrong({ request: { ...good.request, skill: { id: 'x', version: 1 } } });
  wrong({ request: { ...good.request, messages: [] } });
  wrong({ request: { ...good.request, messages: [{ role: 'tool', content: 'x' }] } });
  wrong({ request: { ...good.request, messages: [{ role: 'user' }] } });
  wrong({ request: { ...good.request, temperature: 'low' } });
  wrong({ ...good, timeout_ms: 0 });
  wrong({ ...good, timeout_ms: -1 });
});
