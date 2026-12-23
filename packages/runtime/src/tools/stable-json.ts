export function isAsyncIterable<T>(
  source: Iterable<T> | AsyncIterable<T>,
): source is AsyncIterable<T> {
  return typeof (source as AsyncIterable<T>)[Symbol.asyncIterator] === "function";
}
