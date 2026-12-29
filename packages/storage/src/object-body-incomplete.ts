/**
 * The store found the object and began answering, but its bytes never arrived
 * intact: the body stream failed or ended short of the declared length. A
 * replica that lost the object's data blocks behaves this way on every read,
 * unlike an unreachable store, which fails before answering. Callers that can
 * do without the object may treat a repeated occurrence as the object being
 * gone; a single occurrence can still be a dropped connection.
 */
export class ObjectBodyIncompleteError extends Error {
  readonly objectKey: string;

  constructor(objectKey: string, options?: { cause?: unknown; receivedBytes?: number }) {
    // The key stays a field: messages can reach people, storage paths should not.
    super(
      options?.receivedBytes === undefined
        ? "Object body could not be read completely"
        : `Object body ended after ${options.receivedBytes} bytes`,
      options?.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "ObjectBodyIncompleteError";
    this.objectKey = objectKey;
  }
}
