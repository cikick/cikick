/** Default number of repositories (and per-repo requests) processed at once. */
export const DEFAULT_CONCURRENCY = 8;

export interface ScanOptions {
  /** Max parallel repos / per-repo requests (default 8). */
  concurrency?: number;
}

/** Validate a concurrency value: a positive integer. `undefined` yields the default. */
export function normalizeConcurrency(value: number | undefined): number {
  if (value === undefined) return DEFAULT_CONCURRENCY;
  if (!Number.isInteger(value) || value < 1) throw new Error(`Invalid concurrency ${value}: expected an integer >= 1`);
  return value;
}

/** Resolve the effective concurrency: CLI flag, then config, then the default. */
export function resolveConcurrency(...candidates: (number | undefined)[]): number {
  return normalizeConcurrency(candidates.find((c) => c !== undefined));
}

/**
 * Map `items` with at most `limit` calls of `fn` in flight at once. Results keep the input order.
 * Rejects with the first error; no new work is started after a failure.
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const max = normalizeConcurrency(limit);
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        results[i] = await fn(items[i], i);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(max, items.length) }, worker));
  return results;
}
