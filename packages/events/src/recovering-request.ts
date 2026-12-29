import {
  createInbox,
  ErrorCode,
  headers as natsHeaders,
  NatsError,
  type MsgHdrs,
  type NatsConnection,
  type Subscription,
  type Status,
} from "nats";

/** The answer to a resending request. `resent` when the same delivery was
 * published more than once: an answer that says its copy was never handed
 * on then says nothing about an earlier copy. */
export type RecoveredReply = {
  data: Uint8Array;
  headers?: MsgHdrs;
  resent: boolean;
};

/** Opt-in only for a caller that can safely resend the SAME delivery. Listen
 * before publishing so a responder reconnect cannot strand an outstanding
 * request until its operation deadline. One listener and deadline survive
 * resends; neither receipt recovery nor transport reconnect grants another
 * execution. `headers` go with every copy.
 *
 * `transport.recoveries` fires when the connection came back or the cluster
 * delivery path changed (a lost route can drop the request or its answer
 * without any disconnect); each resends the same delivery.
 *
 * Every copy carries its own reply subject under that one listener. A
 * responder may answer each request delivered to it exactly once (a NATS
 * response permission), and the server counts every delivery of a reply
 * subject against that allowance, so two copies of one reply subject on the
 * same responder connection would leave it no answer at all. With distinct
 * subjects each delivery has its own answer, and whichever arrives first
 * settles the request. */
export async function recoveringRequest(
  connection: NatsConnection,
  subject: string,
  payload: Uint8Array,
  options: { timeout: number; resendOn?: string; headers?: Record<string, string> },
  transport: {
    statuses: (listener: (status: Status) => void) => () => void;
    recoveries: (listener: () => void) => () => void;
  },
): Promise<RecoveredReply> {
  const subscriptions: Subscription[] = [];
  let removeStatuses: (() => void) | undefined;
  let removeRecoveries: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  let published = false;
  let resent = false;
  let sent: ReturnType<typeof natsHeaders> | undefined;
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    sent ??= natsHeaders();
    sent.set(name, value);
  }
  try {
    return await new Promise<RecoveredReply>((resolve, reject) => {
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        // A refusal of a resend cannot certify that the original did not run.
        reject(
          resent
            ? Object.assign(NatsError.errorForCode(ErrorCode.Timeout), { cause: error })
            : error,
        );
      };
      const inbox = createInbox();
      let copies = 0;
      const send = () => {
        if (settled) return;
        resent ||= published;
        try {
          connection.publish(subject, payload, {
            reply: `${inbox}.${++copies}`,
            ...(sent ? { headers: sent } : {}),
          });
          published = true;
        } catch (error) {
          fail(error);
        }
      };
      const watch = (subscription: Subscription) => {
        subscriptions.push(subscription);
        void subscription.closed.then(() =>
          fail(NatsError.errorForCode(ErrorCode.ConnectionClosed)),
        );
      };
      watch(
        connection.subscribe(`${inbox}.*`, {
          callback: (error, message) => {
            if (error) return fail(error);
            if (message.data.length === 0 && message.headers?.code === 503) {
              return fail(NatsError.errorForCode(ErrorCode.NoResponders));
            }
            if (!settled) {
              settled = true;
              resolve({
                data: message.data,
                ...(message.headers ? { headers: message.headers } : {}),
                resent,
              });
            }
          },
        }),
      );
      if (options.resendOn) {
        watch(
          connection.subscribe(options.resendOn, {
            callback: (error) => (error ? fail(error) : send()),
          }),
        );
      }
      removeRecoveries = transport.recoveries(send);
      removeStatuses = transport.statuses((status) => {
        // Core NATS publishes authorization errors on its status feed, not the
        // reply inbox. Preserve the ordinary request API's fail-fast behavior.
        if (
          status.permissionContext?.operation === "publish" &&
          status.permissionContext.subject === subject
        ) {
          fail(NatsError.errorForCode(ErrorCode.PermissionsViolation));
        }
      });
      timer = setTimeout(() => fail(NatsError.errorForCode(ErrorCode.Timeout)), options.timeout);
      send();
    });
  } finally {
    settled = true;
    clearTimeout(timer);
    removeStatuses?.();
    removeRecoveries?.();
    for (const subscription of subscriptions) subscription.unsubscribe();
  }
}
