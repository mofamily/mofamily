// T3.2 真实冒烟（第二步）：墨枢读取墨忆真实导出包 → 组装随附指令（场景 S3）。
// 运行：node --experimental-strip-types scripts/e2e-pack-dispatch.ts
// 默认不调起 WorkBuddy（deeplinkAvailable=false + exe=null，纯组装验证）；
// 最终指令写入临时文件并回读断言——链路走通的机器证据。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listMomemoPacks, loadPackText } from '../src/service/pack.ts';
import { dispatchToWorkbuddy, type DispatchHost } from '../src/service/dispatch-engine.ts';

const packs = await listMomemoPacks();
const pack = packs.find(p => p.count > 0);
if (!pack) {
  console.error('[mohub] 墨忆 exports 目录没有非空记忆包——先跑 momemo scripts/export-real-pack.ts');
  process.exit(1);
}
console.log(`[mohub] 选用墨忆包: ${pack.name}（${pack.project} · ${pack.count} 条）`);
const memoryPack = await loadPackText(pack.file);
console.log('[mohub] 包文本渲染完成，前 200 字符:');
console.log(memoryPack.slice(0, 200));

// 捕获宿主：把最终指令落到临时文件（等价剪贴板，可断言）
const outFile = path.join(os.tmpdir(), `mohub-e2e-${process.pid}-instruction.txt`);
const host: DispatchHost = {
  async openExternal() { console.log('[mohub] （冒烟模式）跳过深链调起'); },
  async launchExe() { console.log('[mohub] （冒烟模式）跳过 exe 调起'); },
  writeClipboard(text) { fs.writeFileSync(outFile, text, 'utf8'); },
  notify() { /* 冒烟不通知 */ },
};
const result = await dispatchToWorkbuddy({
  instruction: '（冒烟）请基于以上项目背景继续开发',
  project: pack.project,
  memoryPack,
  exePath: null,
  deeplinkAvailable: false, // 纯组装验证——真实调起走应用内派发
}, host);

const finalText = fs.readFileSync(outFile, 'utf8');
const checks: Array<[string, boolean]> = [
  ['【项目背景（来自墨忆）】前缀', finalText.startsWith('【项目背景（来自墨忆）】')],
  ['包内条目正文随行', finalText.includes(memoryPack.slice(0, 80))],
  ['【任务】分隔', finalText.includes('【任务】')],
  ['原指令在末尾', finalText.trimEnd().endsWith('（冒烟）请基于以上项目背景继续开发')],
];
console.log(`[mohub] 派发通道: ${result.channel}，指令共 ${finalText.length} 字符`);
let failed = false;
for (const [name, ok] of checks) {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) failed = true;
}
console.log(failed ? '[mohub] S3 冒烟失败' : '[mohub] S3 冒烟通过：墨忆导出包 → 墨枢随附 → 指令组装全链路走通');
console.log('[mohub] 最终指令全文见:', outFile);
process.exit(failed ? 1 : 0);
