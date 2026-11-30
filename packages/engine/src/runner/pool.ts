/**
 * Run `fn` over items with at most `concurrency` in flight. Stops starting new items once
 * `shouldStop()` is true or a fatal error is thrown; waits for in-flight items before rejecting.
 */
export async function runPool<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
  shouldStop: () => boolean = () => false,
): Promise<void> {
  let next = 0;
  let fatal: unknown;
  const worker = async () => {
    while (fatal === undefined && !shouldStop() && next < items.length) {
      const item = items[next++] as T;
      try {
        await fn(item);
      } catch (e) {
        fatal ??= e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker));
  if (fatal !== undefined) throw fatal;
}
