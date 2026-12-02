import * as assert from 'assert';
import { SerialQueue } from '../../src/core/serialQueue';

const fail = (err: unknown): void => assert.fail(String(err));

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe('SerialQueue', () => {
  it('runs jobs one at a time, in order', async () => {
    const q = new SerialQueue();
    const log: string[] = [];
    let running = 0;
    const job = (name: string) => async () => {
      running++;
      assert.strictEqual(running, 1, 'two jobs ran at the same time');
      log.push(`start ${name}`);
      await new Promise((r) => setTimeout(r, 5));
      log.push(`end ${name}`);
      running--;
    };
    q.enqueue('a', job('a'), fail);
    q.enqueue('b', job('b'), fail);
    const result = q.run(async () => {
      log.push('exclusive');
      return 42;
    });
    q.enqueue('c', job('c'), fail);
    assert.strictEqual(await result, 42);
    await q.idle();
    assert.deepStrictEqual(log, ['start a', 'end a', 'start b', 'end b', 'exclusive', 'start c', 'end c']);
  });

  it('drops a key that is already waiting (repeated saves)', async () => {
    const q = new SerialQueue();
    const gate = deferred();
    let runs = 0;
    q.run(() => gate.promise);
    assert.strictEqual(q.enqueue('file', async () => void runs++, fail), true);
    assert.strictEqual(q.enqueue('file', async () => void runs++, fail), false);
    assert.strictEqual(q.enqueue('file', async () => void runs++, fail), false);
    assert.ok(q.isWaiting('file'));
    gate.resolve();
    await q.idle();
    assert.strictEqual(runs, 1);
  });

  it('queues the same key again once its job has started', async () => {
    const q = new SerialQueue();
    const gate = deferred();
    let runs = 0;
    q.enqueue('file', async () => {
      runs++;
      await gate.promise;
    }, fail);
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(q.enqueue('file', async () => void runs++, fail), true);
    gate.resolve();
    await q.idle();
    assert.strictEqual(runs, 2);
  });

  it('reports errors without stopping the queue', async () => {
    const q = new SerialQueue();
    const errors: unknown[] = [];
    q.enqueue('a', async () => {
      throw new Error('boom');
    }, (e) => errors.push(e));
    let ran = false;
    q.enqueue('b', async () => void (ran = true), fail);
    await q.idle();
    assert.strictEqual(errors.length, 1);
    assert.ok(ran);
    await assert.rejects(q.run(async () => {
      throw new Error('exclusive failure');
    }), /exclusive failure/);
  });

  it('drops waiting jobs on dispose', async () => {
    const q = new SerialQueue();
    const gate = deferred();
    let runs = 0;
    q.run(() => gate.promise);
    q.enqueue('a', async () => void runs++, fail);
    q.dispose();
    assert.strictEqual(q.enqueue('b', async () => void runs++, fail), false);
    gate.resolve();
    await q.idle();
    assert.strictEqual(runs, 0);
    await assert.rejects(q.run(async () => 1));
  });
});
