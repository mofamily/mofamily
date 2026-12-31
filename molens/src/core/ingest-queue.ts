// 采集串行队列（P2-9）：把全量采集（doIngest）与单来源采集（molens:ingest-source）排成一条队伍。
//
// 背景：全量采集与单采都会读写同一份账本、来源游标（*-state.json）与源指纹（source-fingerprints.json）。
// 旧版单采绕开 ingestInFlight 互斥，撞上自动/手动全量采集时会交错写同一来源的游标/指纹与账本延迟落盘计数。
// 这里用 promise 链实现最简单的串行队列：前一个任务完成（无论成败）才启动下一个。

export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private active = 0;

  /** 当前是否有任务在跑或排队（仅用于状态展示/断言）。 */
  get pending(): number { return this.active; }

  /** 排队执行 task；前序任务失败不会阻塞后续任务，返回值/异常原样透传给调用方。 */
  run<T>(task: () => Promise<T>): Promise<T> {
    this.active++;
    const result = this.tail.then(task, task).finally(() => { this.active--; });
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }
}
