// 测试用「墨坊」：按家族契约登记进测试用的 registry 分片（端口 + 数据目录里的 token 文件），
// 并给出 /family/chat、/family/health 的标准回应。墨渠只经内核接口调用 agent——
// 这些测试不依赖本机真实的墨坊是否在运行，也不再模拟墨桥（2026-12-12 架构纠偏：墨渠不直接对接墨桥）。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { defineCapability, envelope, register, unregister } from '@mofamily/kernel';

export const MOFANG_PORT = 39999;

export async function registerFakeMofang(env: NodeJS.ProcessEnv, dir: string): Promise<() => Promise<void>> {
  const dataDir = path.join(dir, 'mofang');
  await fs.mkdir(dataDir, { recursive: true });
  await fs.writeFile(path.join(dataDir, 'token'), 'test-token');
  const registered = await register(defineCapability({ id: 'mofang', name: 'test-forge', version: '0', port: MOFANG_PORT, capabilities: ['content-refine'], dataDir }), { env });
  assert.equal(registered.ok, true);
  return async () => { await unregister('mofang', { env, instanceId: registered.manifest?.instanceId }).catch(() => {}); };
}

/** 墨坊 /family/chat 的成功回应（版本信封）：messages 原样进来，content 出去。 */
export function chatOk(content: string, model = 'test-model'): Response {
  return Response.json(envelope({ content, model, provider: 'test-provider' }));
}

export function healthOk(): Response {
  return Response.json(envelope({ ok: true }));
}

/** 请求是不是发往这个路径（端口另由调用方断言）。 */
export function isPath(url: string | URL, suffix: string): boolean {
  return new URL(String(url)).pathname === suffix;
}

/** 请求体里最后一条用户消息（技能运行器发出的 messages）。 */
export function lastUserMessage(init?: RequestInit | null): string {
  const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string }> };
  return body.messages?.filter(message => message.role === 'user').at(-1)?.content ?? '';
}

/** 甄别请求里正文段的第一个锚点（【锚点】标记），没有时为「未标注」。 */
export function firstAnchor(init?: RequestInit | null): string {
  return /【([^\]]+)】/.exec(String(init?.body ?? ''))?.[1] ?? '未标注';
}
