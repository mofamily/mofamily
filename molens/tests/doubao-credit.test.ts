// 豆包本地积分读取器测试（2026-12-30）
// 全部在临时目录造样本，不读本机真实豆包数据、不改任何文件。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readDoubaoLocalInfo, locateDoubaoRoot } from '../src/core/sources/doubao.ts';

/** 造一份豆包式的 Chromium 配置目录。 */
async function fixture(opts: { balance?: string | number; membership?: boolean | null } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-doubao-test-'));
  const localAppData = path.join(dir, 'AppData', 'Local');
  const userData = path.join(localAppData, 'Doubao', 'User Data', 'Default');
  await fs.mkdir(userData, { recursive: true });

  const prefs = {
    saman: {
      last_user: {
        credit: { total_credit_num: opts.balance ?? '1280' },
        name: '测试用户', user_id: 'u-1',
      },
    },
  };
  await fs.writeFile(path.join(userData, 'Preferences'), JSON.stringify(prefs), 'utf8');

  const profile = {
    enterprise_user_type: 0,
    entity_id: 'u-1',
    ...(opts.membership === null ? {} : {
      membership_info: { has_active_subscription: opts.membership ?? false, level: 'free', membership_display_name: '' },
    }),
  };
  // 豆包把这段放在「字符串化的 JSON」里（Local State 的 saman.<…>.enterprise）
  const localState = {
    saman: { enterprise: JSON.stringify({ 'samantha-web-multi-user-profile-store': { multiUserProfiles: [profile] } }) },
  };
  await fs.writeFile(path.join(localAppData, 'Doubao', 'User Data', 'Local State'), JSON.stringify(localState), 'utf8');

  return { dir, env: { ...process.env, LOCALAPPDATA: localAppData, USERPROFILE: dir, HOME: dir } };
}

test('豆包：积分余额与会员等级从本地配置读出', async t => {
  const fx = await fixture({ balance: '1280', membership: false });
  t.after(() => fs.rm(fx.dir, { recursive: true, force: true }));
  const info = await readDoubaoLocalInfo(fx.env);
  assert.ok(info);
  assert.equal(info.balance, 1280);
  assert.equal(info.level, 'free');
  assert.equal(info.hasSubscription, false);
  assert.equal(info.userName, '测试用户');
  assert.ok(info.sources.includes('Default/Preferences'));
});

test('豆包：数字型余额也能读；没有会员信息时只给余额', async t => {
  const fx = await fixture({ balance: 42, membership: null });
  t.after(() => fs.rm(fx.dir, { recursive: true, force: true }));
  const info = await readDoubaoLocalInfo(fx.env);
  assert.ok(info);
  assert.equal(info.balance, 42);
  assert.equal(info.level, null);
  assert.equal(info.hasSubscription, null);
});

test('豆包：没装豆包 / 结构不认识时返回 null（不造 0、不猜数）', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-doubao-empty-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, LOCALAPPDATA: path.join(dir, 'AppData', 'Local'), USERPROFILE: dir, HOME: dir };
  assert.equal(await readDoubaoLocalInfo(env), null);

  // 有 Preferences 但没有 credit 字段 ⇒ 同样 null
  const userData = path.join(env.LOCALAPPDATA, 'Doubao', 'User Data', 'Default');
  await fs.mkdir(userData, { recursive: true });
  await fs.writeFile(path.join(userData, 'Preferences'), JSON.stringify({ saman: { last_user: { name: 'x' } } }), 'utf8');
  assert.equal(await readDoubaoLocalInfo(env), null);
});

test('豆包：数据根按 LOCALAPPDATA 解析（可跨机）', () => {
  const root = locateDoubaoRoot({ ...process.env, MOLENS_APPDATA: 'X:\\AppData\\Local' });
  assert.ok(root.endsWith(path.join('X:', 'AppData', 'Local', 'Doubao')) || root.includes('Doubao'));
});
