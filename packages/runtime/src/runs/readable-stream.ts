import { isAsyncIterable } from "../tools/stable-json";

export function ensureReadableStreamFrom(): void {
  const ctor = globalThis.ReadableStream as
    | (typeof ReadableStream & {
        from?: <T>(source: Iterable<T> | AsyncIterable<T>) => ReadableStream<T>;
      })
    | undefined;
  if (!ctor || typeof ctor.from === "function") {
    return;
  }
  Object.defineProperty(ctor, "from", {
    configurable: true,
    writable: true,
    value<T>(source: Iterable<T> | AsyncIterable<T>): ReadableStream<T> {
      const iterator = isAsyncIterable(source)
        ? source[Symbol.asyncIterator]()
        : source[Symbol.iterator]();
      return new ReadableStream<T>({
        async pull(controller) {
          const next = await iterator.next();
          if (next.done) {
            controller.close();
          } else {
            controller.enqueue(next.value);
          }
        },
        async cancel() {
          await iterator.return?.();
        },
      });
    },
  });
}
