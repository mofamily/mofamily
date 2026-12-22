// 派发引擎（M3/T3.3-T3.4）：通道执行 + 看板落账。
// Electron API（shell/clipboard/Notification）通过 DispatchHost 注入——
// service 层保持 node:test 可测（测试传 stub host），main 层注入真实实现。

import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite } from '@mofamily/kernel';

export interface DispatchHost {
  /** 打开 URL 协议（深链通道 A）。 */
  openExternal(url: string): Promise<void>;
  /** 启动 exe（命令行参数通道 B 的调起部分）。 */
  launchExe(exe: string): Promise<void>;
  /** 写剪贴板（指令投放）。 */
  writeClipboard(text: string): void;
  /** 系统通知（提示用户粘贴指令）。 */
  notify(title: string, body: string): void;
}

export interface BoardEntry {
  time: string;
  software: string;
  project: string;
  instruction: string;
  channel: string;
  state: 'delivered' | 'failed';
  error?: string;
  /** 随附的记忆包文件名（T4.1，审计用）。 */
  pack?: string;
}

/** 看板落账：追加一行到 dispatch.jsonl（失败静默——看板是旁观者）。
 *  轮转：超过 500 行时裁剪旧行——年增 ~2-3MB 不再无限增长。 */
export async function appendBoard(
  boardFile: string,
  entry: BoardEntry,
): Promise<void> {
  try {
    await fs.mkdir(path.dirname(boardFile), { recursive: true });
    await fs.appendFile(boardFile, `${JSON.stringify(entry)}\n`, 'utf8');
    // 轮转：超过 500 行时只保留最近 200 行
    const raw = await fs.readFile(boardFile, 'utf8').catch(() => '');
    const lines = raw.split('\n').filter(Boolean);
    if (lines.length > 500) {
      const trimmed = lines.slice(-200).join('\n') + '\n';
      await atomicWrite(boardFile, trimmed);
    }
  } catch { /* 看板失败不影响派发结果 */ }
}

export async function readBoard(boardFile: string, limit = 50): Promise<BoardEntry[]> {
  try {
    const raw = await fs.readFile(boardFile, 'utf8');
    const entries: BoardEntry[] = [];
    for (const line of raw.split('\n').filter(Boolean).slice(-limit)) {
      try {
        entries.push(JSON.parse(line) as BoardEntry);
      } catch { /* 损坏行跳过（不产生占位垃圾） */ }
    }
    return entries.reverse();
  } catch {
    return [];
  }
}

export interface WorkbuddyDispatchInput {
  instruction: string;
  project: string;
  memoryPack?: string;
  /** probe 解析出的 exe 路径（注册表），深链失败时兜底调起。 */
  exePath: string | null;
  /** 深链是否可用（probe.dispatchChannels 含 deeplink）。 */
  deeplinkAvailable: boolean;
}

/**
 * WorkBuddy 派发（v1 组合通道）：
 *   1. 剪贴板写入指令（含记忆包前缀）——R2 结论：指令携带格式未证实，剪贴板是唯一可靠投放；
 *   2. 调起 WorkBuddy（通道 A 深链实测有效；深链失败降级 exe 直启；再失败降级纯剪贴板）；
 *   3. 深链/exe 调起成功时静默（WorkBuddy 会话里用户粘贴即发）；纯剪贴板降级时系统通知引导。
 * 就位判定：调起成功 + 剪贴板写入 = delivered（指令已就位，不含执行回执——M3 二阶段）。
 */
export async function dispatchToMofang(
  input: { instruction: string; project: string; memoryPack?: string; exePath: string | null },
  host: DispatchHost,
): Promise<{ channel: 'clipboard'; instruction: string }> {
  const instruction = input.memoryPack
    ? `【项目背景（来自墨忆）】\n${input.memoryPack}\n\n【任务】\n${input.instruction}`
    : input.instruction;
  host.writeClipboard(instruction);
  if (input.exePath) {
    try {
      await host.launchExe(input.exePath);
      host.notify('墨枢派发', '墨坊已调起，指令已复制：请粘贴并发送。');
      return { channel: 'clipboard', instruction };
    } catch { /* 调起失败仍保留可用的剪贴板交付 */ }
  }
  host.notify('墨枢派发', '指令已复制到剪贴板：请手动打开墨坊并粘贴发送。');
  return { channel: 'clipboard', instruction };
}

export async function dispatchToWorkbuddy(
  input: WorkbuddyDispatchInput,
  host: DispatchHost,
): Promise<{ channel: 'deeplink' | 'exe' | 'clipboard'; instruction: string }> {
  const instruction = input.memoryPack
    ? `【项目背景（来自墨忆）】\n${input.memoryPack}\n\n【任务】\n${input.instruction}`
    : input.instruction;
  host.writeClipboard(instruction);
  // 通道 A：深链调起（失败各自降级，不吞 exe 兜底）
  if (input.deeplinkAvailable) {
    try {
      await host.openExternal('workbuddy://open');
      return { channel: 'deeplink', instruction };
    } catch { /* 深链失败——降级 exe */ }
  }
  // 通道 B：exe 直启兜底
  if (input.exePath) {
    try {
      await host.launchExe(input.exePath);
      return { channel: 'exe', instruction };
    } catch { /* exe 失败——降级纯剪贴板 */ }
  }
  // 通道 C：纯剪贴板 + 通知引导
  host.notify('墨枢派发', '指令已复制到剪贴板：请手动打开 WorkBuddy 并粘贴发送。');
  return { channel: 'clipboard', instruction };
}
