// 墨家族 MCP 网关 stdio 入口：外部 agent 配这一条命令即可。
//   node --experimental-strip-types G:\15_mofamily\mofamily-mcp\src\index.ts --providers momemo,mokb --prefer momemo

import { parseArgs, startGateway } from './gateway.ts';

try {
  const opts = parseArgs(process.argv.slice(2));
  await startGateway(opts);
  process.stderr.write(`[mofamily-mcp] 网关就绪（providers=${opts.providers?.join(',') || 'registry-all'}）\n`);
} catch (error) {
  process.stderr.write(`[mofamily-mcp] 启动失败：${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
