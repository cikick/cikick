import { describe, expect, it } from 'vitest';
import { withLoader } from '../src/loader.js';

const stream = (isTTY: boolean) => {
  const writes: string[] = [];
  return { isTTY, write: (s: string) => (writes.push(s), true), writes } as any;
};

describe('withLoader', () => {
  it('is silent without a TTY and returns the result', async () => {
    const s = stream(false);
    expect(await withLoader('x', async () => 42, { stream: s })).toBe(42);
    expect(s.writes).toEqual([]);
  });
  it('draws text on a TTY and clears the line afterwards, even on error', async () => {
    const s = stream(true);
    await expect(
      withLoader(
        'Fetching…',
        async () => {
          throw new Error('boom');
        },
        { stream: s },
      ),
    ).rejects.toThrow('boom');
    expect(s.writes.join('')).toContain('Fetching…');
    expect(s.writes.at(-1)).toContain('\x1b[?25h');
  });
});
