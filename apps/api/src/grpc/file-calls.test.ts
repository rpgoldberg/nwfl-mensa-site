// A file call's place and its interceptor, without a server (test/grpc/file-calls.test.ts has the whole of it).
import { Code, createContextValues } from '@connectrpc/connect';
import { describe, expect, it } from 'vitest';
import { FileCall, fileCallInterceptor } from './file-calls.js';
import { REQUEST_INFO } from './request.js';

const place = () => {
  const seen = { ended: 0, released: 0 };
  const call = new FileCall(60_000, () => (seen.ended += 1), () => (seen.released += 1));
  return { seen, call };
};

describe('FileCall', () => {
  it('gives its place back once, when closed between steps, and begins no step after', async () => {
    const { seen, call } = place();
    expect(await call.work(() => Promise.resolve('a'))).toBe('a');
    call.close();
    expect(seen).toEqual({ ended: 0, released: 1 });
    let begun = false;
    await expect(call.work(() => Promise.resolve((begun = true)))).rejects.toMatchObject({ code: Code.Canceled });
    expect(begun).toBe(false);
    expect(seen).toEqual({ ended: 0, released: 1 });
  });

  it('closed during a step, gives its place back when the step is over, one that fails included', async () => {
    const { seen, call } = place();
    let fail = (): void => {};
    const step = call.work(() => new Promise((_resolve, reject) => (fail = () => reject(new Error('gone')))));
    call.close();
    expect(seen.released).toBe(0);
    fail();
    await expect(step).rejects.toThrow('gone');
    expect(seen).toEqual({ ended: 0, released: 1 });
  });
});

describe('fileCallInterceptor', () => {
  it('hands an answer that is not a stream on as it is, within a file call and without one', async () => {
    const { seen, call } = place();
    const answer = { stream: false };
    for (const file of [undefined, call]) {
      const contextValues = createContextValues().set(REQUEST_INFO, { id: 'a', reached: false, ...(file === undefined ? {} : { file }) });
      expect(await fileCallInterceptor()(() => Promise.resolve(answer as never))({ contextValues } as never)).toBe(answer);
    }
    call.close();
    expect(seen).toEqual({ ended: 0, released: 1 });
  });

  it('lets the source of a stream go when its reader leaves, and when the call is closed', async () => {
    for (const leave of ['reader', 'closed'] as const) {
      const { seen, call } = place();
      let letGo = 0;
      async function* source() {
        try {
          yield await Promise.resolve('a');
          yield 'b';
        } finally {
          letGo += 1;
        }
      }
      const contextValues = createContextValues().set(REQUEST_INFO, { id: 'a', reached: false, file: call });
      const answer = (await fileCallInterceptor()(() => Promise.resolve({ stream: true, message: source() } as never))({ contextValues } as never)) as unknown as { message: AsyncGenerator<string> };
      expect(await answer.message.next()).toEqual({ value: 'a', done: false });
      expect(letGo).toBe(0);
      if (leave === 'reader') await answer.message.return(undefined);
      call.close();
      if (leave === 'closed') await expect(answer.message.next()).rejects.toMatchObject({ code: Code.Canceled });
      expect(letGo).toBe(1);
      expect(seen).toEqual({ ended: 0, released: 1 });
    }
  });
});
