/**
 * Runs tasks one at a time, in order, so that two transfers never use the
 * connection at the same time.
 *
 * Keyed jobs (`enqueue`) are de-duplicated: a key that is already waiting is not
 * added twice, so saving the same file ten times in a row produces at most one
 * upload waiting behind the one in progress.
 */
export class SerialQueue {
  private tail: Promise<void> = Promise.resolve();
  private readonly waiting = new Set<string>();
  private disposed = false;
  private size = 0;

  /** Number of jobs waiting or running. */
  get pendingCount(): number {
    return this.size;
  }

  isWaiting(key: string): boolean {
    return this.waiting.has(key);
  }

  /**
   * Queues `job` under `key`. Returns false when the same key is already waiting
   * (the job is then dropped, the waiting one will do the work) or the queue is disposed.
   */
  enqueue(key: string, job: () => Promise<void>, onError: (err: unknown) => void): boolean {
    if (this.disposed || this.waiting.has(key)) {
      return false;
    }
    this.waiting.add(key);
    this.chain(async () => {
      this.waiting.delete(key);
      if (this.disposed) {
        return;
      }
      try {
        await job();
      } catch (err) {
        onError(err);
      }
    });
    return true;
  }

  /** Runs `fn` exclusively, after everything queued before it, and returns its result. */
  run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new Error('File d\'attente fermée'));
    }
    return new Promise<T>((resolve, reject) => {
      this.chain(async () => {
        try {
          resolve(await fn());
        } catch (err) {
          reject(err);
        }
      });
    });
  }

  /** Resolves once every job queued so far has finished. */
  idle(): Promise<void> {
    return this.tail;
  }

  /** Drops waiting jobs. The job in progress, if any, is left to finish (or be aborted by its owner). */
  dispose(): void {
    this.disposed = true;
    this.waiting.clear();
  }

  private chain(task: () => Promise<void>): void {
    this.size++;
    this.tail = this.tail.then(task).finally(() => {
      this.size--;
    });
  }
}
