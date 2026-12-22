import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const version = 'v1.5.6';
const platform = process.platform === 'win32' ? 'windows_amd64' : process.platform === 'darwin' ? 'osx_arm64' : 'linux_amd64';
const source = process.env.MOKB_DUCKPGQ_EXTENSION || path.join(os.homedir(), '.duckdb', 'extensions', version, platform, 'duckpgq.duckdb_extension');
if (!fs.existsSync(source)) {
  throw new Error(`未找到 DuckPGQ 扩展：${source}。请先在 DuckDB 执行 INSTALL duckpgq FROM community，或用 MOKB_DUCKPGQ_EXTENSION 指定扩展路径。`);
}
const targetDir = path.resolve('build', 'duckpgq');
fs.mkdirSync(targetDir, { recursive: true });
fs.copyFileSync(source, path.join(targetDir, 'duckpgq.duckdb_extension'));
const info = `${source}.info`;
if (fs.existsSync(info)) fs.copyFileSync(info, path.join(targetDir, 'duckpgq.duckdb_extension.info'));
console.log(`DuckPGQ 扩展已打包：${targetDir}`);
