/** 异步读改写串行队列：每个任务执行时才读取最新状态，失败不阻塞后续任务。 */
export function createSerialQueue(): <T>(work: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const run = tail.then(work, work);
    tail = run.catch(() => {});
    return run;
  };
}

/** 在串行队列中对一个内存值做读改写；updater 在真正执行时读取 current。 */
export function createStateMutator<T>(initial: T, persist: (next: T) => Promise<T>): {
  get(): T;
  update(updater: (current: T) => T): Promise<T>;
} {
  let current = initial;
  const enqueue = createSerialQueue();
  return {
    get: () => current,
    update: updater => enqueue(async () => {
      current = await persist(updater(current));
      return current;
    }),
  };
}
