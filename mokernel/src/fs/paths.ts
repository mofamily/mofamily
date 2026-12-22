// 家族路径解析：数据根、产品子目录、共享模型目录、注册表、技能库。
// 全部现算（不缓存常量），调用方随时拿到与当前环境一致的值。

import os from 'node:os';
import path from 'node:path';

/**
 * 家族数据根：Windows 用 %APPDATA%\MoFamily（与墨桥 %APPDATA%\MoBridge 同体例），
 * 非 Windows 兜底 ~/.mofamily。家族共享数据（registry/models）与各产品私有子目录都在这里。
 */
export function familyRoot(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  const appData = env.APPDATA;
  if (appData) return path.join(appData, 'MoFamily');
  return path.join(home, '.mofamily');
}

/** 产品私有数据目录：familyRoot\<product>。 */
export function productDir(product: string, env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return path.join(familyRoot(env, home), product);
}

/** 共享模型目录：本地 embedding/推理模型统一放这里，家族各产品共用（避免重复下载）。 */
export function modelsDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return path.join(familyRoot(env, home), 'models');
}

/**
 * 能力注册表分片目录：familyRoot\registry\，每个产品一个 <id>.json（无锁分片，零竞争）。
 * 家族注册表是端口的唯一真源——消费方永远从这里拿真实端口。
 */
export function registryDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return path.join(familyRoot(env, home), 'registry');
}

/**
 * 技能库源根（墨忆技能分区的物理同步目标）。
 * 默认放在家族数据根下（familyRoot/skills）；环境变量 MOFAMILY_SKILLS_DIR 可覆盖。
 */
export function skillsRoot(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return env.MOFAMILY_SKILLS_DIR || path.join(familyRoot(env, home), 'skills');
}

/**
 * 路径包含判定：file 是否落在 root 目录内部（file === root 也算在内，与墨库 open-doc 同口径）。
 * 基于 path.relative 而非字符串前缀——Windows 盘符大小写（c:\ 与 C:\）、尾分隔符都能正确归一；
 * `..` 逃逸与跨盘符（relative 形如 `..\..` 或盘符绝对路径）一律判 false。家族统一原语：
 * 墨库 IPC/HTTP 两入口、墨枢记忆包读取都走这里，禁止再各自拼 startsWith 前缀判断。
 */
export function pathWithin(root: string, file: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(file));
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}
