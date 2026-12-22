// paths 测试：%APPDATA% 有无两种环境、skills 环境变量覆盖。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { familyRoot, productDir, modelsDir, registryDir, skillsRoot } from '../src/fs/paths.ts';

test('familyRoot：%APPDATA% 存在时用 %APPDATA%\\MoFamily', () => {
  const root = familyRoot({ APPDATA: 'D:\\Data' } as NodeJS.ProcessEnv, 'C:\\Users\\x');
  assert.equal(root, path.join('D:\\Data', 'MoFamily'));
});

test('familyRoot：%APPDATA% 缺失时兜底 ~/.mofamily', () => {
  const root = familyRoot({} as NodeJS.ProcessEnv, 'C:\\Users\\x');
  assert.equal(root, path.join('C:\\Users\\x', '.mofamily'));
});

test('productDir：产品子目录挂在家族根下', () => {
  const dir = productDir('mohub', { APPDATA: 'D:\\Data' } as NodeJS.ProcessEnv);
  assert.equal(dir, path.join('D:\\Data', 'MoFamily', 'mohub'));
});

test('modelsDir：共享模型目录', () => {
  const dir = modelsDir({ APPDATA: 'D:\\Data' } as NodeJS.ProcessEnv);
  assert.equal(dir, path.join('D:\\Data', 'MoFamily', 'models'));
});

test('registryDir：注册表分片目录在家族根', () => {
  const dir = registryDir({ APPDATA: 'D:\\Data' } as NodeJS.ProcessEnv);
  assert.equal(dir, path.join('D:\\Data', 'MoFamily', 'registry'));
});

test('skillsRoot：环境变量优先，否则家族数据根下', () => {
  assert.equal(skillsRoot({ MOFAMILY_SKILLS_DIR: 'E:\\skills' } as NodeJS.ProcessEnv), 'E:\\skills');
  // 默认值改为 familyRoot/skills（不再硬编码 G:\14_skills）
  const expected = path.join(familyRoot({} as NodeJS.ProcessEnv), 'skills');
  assert.equal(skillsRoot({} as NodeJS.ProcessEnv), expected);
  assert.ok(typeof skillsRoot(process.env) === 'string');
  assert.ok(os.tmpdir().length > 0); // 保持 os 引用有效
});
