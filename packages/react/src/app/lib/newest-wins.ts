/**
 * Runs overlapping loads so the newest one wins. A load that finishes after a
 * newer one started asks `newer()` and hands over to that result instead of
 * writing what it read, which may be older.
 */
export function createNewestWins<T>(): (
  load: (newer: () => Promise<T> | null) => Promise<T>,
) => Promise<T> {
  let newest: { generation: number; result: Promise<T> } | null = null;
  return (load) => {
    const generation = (newest?.generation ?? 0) + 1;
    const result = load(() => (newest && newest.generation !== generation ? newest.result : null));
    newest = { generation, result };
    return result;
  };
}
