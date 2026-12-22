import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface DirProbeResult {
  path: string;
  exists: boolean;
  directory: boolean;
  readable: boolean;
  writable: boolean;
  error?: string;
}

export interface ProcessProbeResult {
  name: string;
  running: boolean;
  pids: number[];
}

export async function probeDir(target: string): Promise<DirProbeResult> {
  const result: DirProbeResult = { path: target, exists: false, directory: false, readable: false, writable: false };
  try {
    const stat = await fs.stat(target);
    result.exists = true;
    result.directory = stat.isDirectory();
    if (!result.directory) return result;
    await fs.access(target, fs.constants.R_OK);
    result.readable = true;
    try {
      await fs.access(target, fs.constants.W_OK);
      result.writable = true;
    } catch (error) {
      result.error = (error as Error).message;
    }
  } catch (error) {
    result.error = (error as Error).message;
  }
  return result;
}

export async function probeProcess(names: string[], opts: { platform?: NodeJS.Platform; execFileImpl?: typeof execFileAsync; timeoutMs?: number } = {}): Promise<ProcessProbeResult[]> {
  const wanted = [...new Set(names.map(name => name.toLowerCase()))];
  if (!wanted.length) return [];
  const platform = opts.platform ?? process.platform;
  const run = opts.execFileImpl ?? execFileAsync;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  let rows: Array<{ name: string; pid: number }> = [];
  try {
    if (platform === 'win32') {
      const { stdout } = await run('tasklist', ['/FO', 'CSV', '/NH'], { windowsHide: true, maxBuffer: 4 * 1024 * 1024, timeout: timeoutMs });
      rows = stdout.split(/\r?\n/).flatMap(line => {
        const match = /^"([^"]+)","(\d+)"/.exec(line.trim());
        return match ? [{ name: match[1], pid: Number(match[2]) }] : [];
      });
    } else {
      const { stdout } = await run('ps', ['-eo', 'pid=,comm='], { maxBuffer: 4 * 1024 * 1024 });
      rows = stdout.split(/\r?\n/).flatMap(line => {
        const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
        return match ? [{ name: pathBasename(match[2]), pid: Number(match[1]) }] : [];
      });
    }
  } catch {
    return wanted.map(name => ({ name, running: false, pids: [] }));
  }
  return wanted.map(name => {
    const pids = rows.filter(row => row.name.toLowerCase() === name || row.name.toLowerCase() === `${name}.exe`).map(row => row.pid);
    return { name, running: pids.length > 0, pids };
  });
}

function pathBasename(value: string): string {
  return value.split(/[\\/]/).pop() ?? value;
}
