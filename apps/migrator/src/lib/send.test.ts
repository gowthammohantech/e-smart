import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from './api';
import { failureOf, inChunks, runControl, saveEach, sendTiming, STOPPED_MESSAGE, tally, type Outcome, type SendResult } from './kit';

/**
 * The one way every sheet is sent: the same batch keeps its key on every try, a refused batch is split to find the
 * bad row, a server that cannot be reached is waited for (never answered by splitting), and when waiting is not
 * enough the run asks the person to try again or stop.
 */
const ok = (n: number): SendResult => tally(Array.from({ length: n }, (_, index) => ({ index, status: 'created' as const })));
const down = () => new TypeError('Failed to fetch');
const apiError = (status: number, code?: string) => new ApiError(status, { status, title: 'x', ...(code && { code }), detail: `HTTP ${status} ${code ?? ''}` } as never);

const real = { ...sendTiming };
let healthy = true;
beforeEach(() => {
  sendTiming.waits = [0, 0, 0];
  sendTiming.stillSaving = { every: 0, times: 3 };
  sendTiming.sleep = async () => {};
  sendTiming.healthy = async () => healthy;
  healthy = true;
});
afterEach(() => {
  Object.assign(sendTiming, real);
  runControl.pause = undefined;
  runControl.signal = undefined;
});

describe('why a call failed decides what happens next', () => {
  it('no answer, a restart or a busy server is temporary; signed out is refused; a refused body is about the rows', () => {
    expect(failureOf(down())).toBe('temporary');
    expect(failureOf(new TypeError('The request timed out'))).toBe('temporary');
    for (const s of [429, 500, 502, 503, 504]) expect(failureOf(apiError(s))).toBe('temporary');
    expect(failureOf(apiError(409, 'IDEMPOTENT_REQUEST_IN_PROGRESS'))).toBe('temporary');
    for (const s of [401, 403, 404]) expect(failureOf(apiError(s))).toBe('refused');
    for (const s of [400, 409, 413, 422]) expect(failureOf(apiError(s))).toBe('rows');
    // A slip in our own code is not the network.
    expect(failureOf(new TypeError("Cannot read properties of undefined (reading 'id')"))).toBe('rows');
    expect(failureOf(new Error('No answer from the server'))).toBe('rows');
  });
});

describe('a server that cannot be reached', () => {
  it('is waited for, and the same batch goes again with the same key, unsplit', async () => {
    const keys: string[] = [];
    const sizes: number[] = [];
    let calls = 0;
    const out = await inChunks([1, 2, 3, 4], async (chunk, key) => {
      keys.push(key);
      sizes.push(chunk.length);
      if (++calls <= 2) throw down();
      return ok(chunk.length);
    }, 4);
    expect(out.created).toBe(4);
    expect(sizes).toEqual([4, 4, 4]);
    expect(new Set(keys).size).toBe(1);
  });

  it('pauses after the waits; trying again sends the same batch with the same key', async () => {
    const keys: string[] = [];
    let calls = 0;
    const asked: string[] = [];
    runControl.pause = async (message) => {
      asked.push(message);
      return true;
    };
    healthy = false;
    const out = await inChunks([1, 2], async (chunk, key) => {
      keys.push(key);
      if (++calls <= 4) throw down();
      return ok(chunk.length);
    }, 2);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/Can’t reach the server/);
    expect(out.created).toBe(2);
    expect(calls).toBe(5);
    expect(new Set(keys).size).toBe(1);
  });

  it('stopping at the pause leaves the rows not sent, and says so', async () => {
    runControl.pause = async () => false;
    healthy = false;
    let calls = 0;
    const out = await inChunks([1, 2, 3], async () => {
      calls += 1;
      throw apiError(503);
    }, 3);
    expect(out.invalid).toBe(3);
    expect(out.results.every((r) => r.message === STOPPED_MESSAGE)).toBe(true);
    // One try and three waits; never split.
    expect(calls).toBeLessThanOrEqual(4);
  });

  it('with nobody to ask, the rows carry the error and the batch is not split', async () => {
    healthy = false;
    const sizes: number[] = [];
    const out = await inChunks([1, 2, 3, 4], async (chunk) => {
      sizes.push(chunk.length);
      throw down();
    }, 4);
    expect(sizes).toEqual([4, 4, 4, 4]);
    expect(out.invalid).toBe(4);
    expect(out.results[0].message).toMatch(/Can’t reach the server/);
  });

  it('batches failing together share one question', async () => {
    healthy = false;
    let questions = 0;
    let release!: (v: boolean) => void;
    runControl.pause = () => {
      questions += 1;
      return new Promise<boolean>((resolve) => (release = resolve));
    };
    let up = false;
    const run = inChunks([1, 2, 3, 4], async (chunk) => {
      if (!up) throw down();
      return ok(chunk.length);
    }, 1, 4);
    await new Promise((r) => setTimeout(r, 20));
    up = true;
    release(true);
    const out = await run;
    expect(questions).toBe(1);
    expect(out.created).toBe(4);
  });

  it('a batch the server is still saving from an earlier try is waited for, then answered as it was', async () => {
    let calls = 0;
    const out = await inChunks([1, 2], async (chunk) => {
      if (++calls <= 2) throw apiError(409, 'IDEMPOTENT_REQUEST_IN_PROGRESS');
      return ok(chunk.length);
    }, 2);
    expect(out.created).toBe(2);
    expect(calls).toBe(3);
  });
});

describe('a server that is up but fails on a batch', () => {
  it('splits it to find the row it cannot take, without waiting again on every piece', async () => {
    const sizes: number[] = [];
    const out = await inChunks(Array.from({ length: 8 }, (_, i) => i), async (chunk) => {
      sizes.push(chunk.length);
      if (chunk.includes(5)) throw apiError(500);
      return ok(chunk.length);
    }, 8);
    expect(out.created).toBe(7);
    expect(out.results[5]).toMatchObject({ status: 'invalid' });
    // The whole batch: one try and three waits. Each piece after that: one try.
    expect(sizes.filter((n) => n === 8)).toHaveLength(4);
    expect(sizes.filter((n) => n < 8).length).toBeLessThanOrEqual(6);
  });

  it('a call that is not allowed is not split: every row gets the reason at once', async () => {
    let calls = 0;
    const out = await inChunks([1, 2, 3, 4], async () => {
      calls += 1;
      throw apiError(403);
    }, 4);
    expect(calls).toBe(1);
    expect(out.invalid).toBe(4);
  });
});

describe('records saved one call each', () => {
  it('keep their key across tries and land at their own index', async () => {
    const keys = new Map<number, Set<string>>();
    const tries = new Map<number, number>();
    const results: Outcome[] = [{ index: 0, status: 'created' }, { index: 1, status: 'duplicate' }, { index: 2, status: 'created' }, { index: 3, status: 'created' }];
    await saveEach(
      [{ index: 0 }, { index: 2 }, { index: 3 }],
      async ({ index }, key) => {
        keys.set(index, (keys.get(index) ?? new Set()).add(key));
        tries.set(index, (tries.get(index) ?? 0) + 1);
        if (index === 2 && tries.get(index)! < 2) throw down();
        if (index === 3) throw apiError(422);
      },
      results,
    );
    expect(results.map((r) => r.status)).toEqual(['created', 'duplicate', 'created', 'invalid']);
    expect(keys.get(2)!.size).toBe(1);
    expect(tries.get(2)).toBe(2);
  });
});
