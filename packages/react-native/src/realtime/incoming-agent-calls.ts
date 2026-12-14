import type { AgentCall, OpenGeniClient } from "@opengeni/sdk";
import type { ChatClient } from "@opengeni/sdk";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  NativeCallAdapter,
  NativeIncomingCall,
  NativeIncomingCallEndReason,
} from "./native-call";

/** How often a ringing phone checks whether the call was settled elsewhere. */
const WATCH_INTERVAL_MS = 1_500;

/** The ring to stop when the server settled a call this phone did not answer. */
export function incomingEndReason(call: Pick<AgentCall, "state">): NativeIncomingCallEndReason {
  switch (call.state) {
    case "answered":
      return "answeredElsewhere";
    case "declined":
      return "declinedElsewhere";
    case "missed":
      return "unanswered";
    default:
      return "remoteEnded";
  }
}

export type IncomingAgentCallsOptions = {
  client: ChatClient<OpenGeniClient>;
  callAdapter: NativeCallAdapter | null;
  /** Listen during startup, but wait to use the client until it is signed in. Defaults to true. */
  ready?: boolean | undefined;
  /** The signed-in person, if known. Explicit null means signed out, not loading. */
  subjectId?: string | null | undefined;
  /** Prepare without accepting; provider preconnection requires a native silent-audio gate. */
  onRinging?(call: NativeIncomingCall, device: string): void;
  /** Release preparation when the ring or system call ends. */
  onEnded?(callId: string): void;
  /** The person answered and the server gave the call to this phone: start voice. */
  onAnswered(call: NativeIncomingCall, device: string): void;
  /** Answering failed (offline, or the server refused). */
  onError?(error: unknown): void;
};

/**
 * Agents calling this phone. While a call rings, the phone follows it on the
 * server, so a call answered or declined on another phone, or cancelled by the
 * agent, stops ringing here. Answering claims it (the first phone wins) and
 * hands it to `onAnswered`; declining tells the server, which tells the agent.
 */
export function useIncomingAgentCalls(options: IncomingAgentCallsOptions): void {
  const { callAdapter } = options;
  const incoming = callAdapter?.incoming;
  const latest = useRef(options);
  const refresh = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    const previous = latest.current;
    latest.current = options;
    if (
      previous.callAdapter === callAdapter &&
      (previous.client !== options.client ||
        previous.ready !== options.ready ||
        previous.subjectId !== options.subjectId)
    ) {
      refresh.current?.();
    }
  });

  useLayoutEffect(() => {
    if (!callAdapter || !incoming) return;
    let disposed = false;
    // Native answer/decline events are delivered once. Keep the listener and
    // the in-flight launch replay across both server and credential restoration.
    const pending = new Map<
      string,
      { call: NativeIncomingCall; until: number; timer: ReturnType<typeof setTimeout> }
    >();
    const watchers = new Map<string, ReturnType<typeof setInterval>>();
    /** The last state each call was handled in, so a replay does nothing. */
    const handled = new Map<string, NativeIncomingCall["state"]>();
    const preparations = new Set<string>();
    const devices = new Map<string, string>();
    const deviceFor = (callId: string) => {
      let device = devices.get(callId);
      if (!device) {
        device = `${callId}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2)}`;
        devices.set(callId, device);
      }
      return device;
    };
    const prepare = (call: NativeIncomingCall) => {
      if (preparations.has(call.callId)) return;
      preparations.add(call.callId);
      latest.current.onRinging?.(call, deviceFor(call.callId));
    };
    const release = (callId: string) => {
      if (preparations.delete(callId)) latest.current.onEnded?.(callId);
    };

    const stopWatching = (callId: string) => {
      const timer = watchers.get(callId);
      if (timer !== undefined) clearInterval(timer);
      watchers.delete(callId);
    };

    const ringing = (call: NativeIncomingCall, client: IncomingAgentCallsOptions["client"]) => {
      if (handled.has(call.callId) || watchers.has(call.callId)) return;
      handled.set(call.callId, "ringing");
      prepare(call);
      const check = async () => {
        try {
          const current = await client.getAgentCall(call.workspaceId, call.callId);
          if (disposed || !watchers.has(call.callId) || current.state === "ringing") return;
          stopWatching(call.callId);
          handled.set(call.callId, "declined");
          release(call.callId);
          incoming.endIncomingCall(call.callId, incomingEndReason(current));
        } catch {
          // Offline for a moment: keep ringing; the ring ends on its own deadline.
        }
      };
      watchers.set(
        call.callId,
        setInterval(() => void check(), WATCH_INTERVAL_MS),
      );
      void check();
    };

    const answered = async (
      call: NativeIncomingCall,
      client: IncomingAgentCallsOptions["client"],
    ) => {
      if (handled.get(call.callId) === "answered" || handled.get(call.callId) === "declined")
        return;
      handled.set(call.callId, "answered");
      stopWatching(call.callId);
      // Cold launch can deliver Answer without the earlier ringing event.
      prepare(call);
      try {
        // Names this answer, so a phone that lost the race to another learns it did.
        const device = deviceFor(call.callId);
        const result = await client.answerAgentCall(call.workspaceId, call.callId, { device });
        if (disposed || handled.get(call.callId) !== "answered") return;
        if (result.state === "answered" && result.answeredHere === true) {
          preparations.delete(call.callId);
          latest.current.onAnswered(call, device);
          return;
        }
        incoming.endIncomingCall(call.callId, incomingEndReason(result));
        release(call.callId);
      } catch (error) {
        if (disposed || handled.get(call.callId) !== "answered") return;
        incoming.endIncomingCall(call.callId, "failed");
        release(call.callId);
        latest.current.onError?.(error);
      }
    };

    const declined = (call: NativeIncomingCall, client: IncomingAgentCallsOptions["client"]) => {
      if (handled.get(call.callId) === "declined") return;
      handled.set(call.callId, "declined");
      stopWatching(call.callId);
      release(call.callId);
      void client.declineAgentCall(call.workspaceId, call.callId).catch(() => undefined);
    };

    const forget = (id: string) => {
      const entry = pending.get(id);
      if (entry) clearTimeout(entry.timer);
      pending.delete(id);
    };
    const finish = (id: string, reason: NativeIncomingCallEndReason) => {
      forget(id);
      handled.set(id, "declined");
      stopWatching(id);
      release(id);
      incoming.endIncomingCall(id, reason);
    };
    const handle = (call: NativeIncomingCall) => {
      const { callId: id } = call;
      const prior = handled.get(id);
      if (prior === "declined" || (prior === "answered" && call.state !== "declined")) return;
      const { ready, client, subjectId } = latest.current;
      if (subjectId === null || (subjectId && call.subjectId && subjectId !== call.subjectId)) {
        finish(id, "failed");
        return;
      }
      const deadline = call.ringUntil ? Date.parse(call.ringUntil) : NaN;
      if (prior === undefined && deadline <= Date.now()) {
        finish(id, "unanswered");
        return;
      }
      if (ready === false) {
        const entry = pending.get(id);
        // A snapshot taken before the live answer may arrive after it.
        if (entry) {
          if (entry.call.state === "ringing" || call.state === "declined") entry.call = call;
          return;
        }
        // Native stops its ring timer on Answer. Do not leave a silent system
        // call running if the phone never unlocks. Same fallback as CallKit.
        const until = Number.isFinite(deadline) ? deadline : Date.now() + 40_000;
        const timer = setTimeout(() => finish(id, "unanswered"), Math.max(0, until - Date.now()));
        pending.set(id, { call, until, timer });
        return;
      }
      if (call.state === "answered") void answered(call, client);
      else if (call.state === "declined") declined(call, client);
      else ringing(call, client);
    };

    refresh.current = () => {
      // Never carry a running watch or an in-flight claim to another client.
      for (const id of preparations) finish(id, "failed");
      if (latest.current.ready === false && latest.current.subjectId !== null) return;
      for (const [id, { call, until }] of pending) {
        forget(id);
        if (until <= Date.now()) finish(id, "unanswered");
        else handle(call);
      }
    };

    const unsubscribe = callAdapter.subscribe((event) => {
      if (event.type === "incoming") handle(event.call);
      else if (event.type === "incomingAnswered") handle({ ...event.call, state: "answered" });
      else if (event.type === "incomingDeclined") handle({ ...event.call, state: "declined" });
      else if (event.type === "incomingEnded" || event.type === "ended") {
        forget(event.callId);
        stopWatching(event.callId);
        handled.set(event.callId, "declined");
        if (preparations.has(event.callId)) release(event.callId);
        else latest.current.onEnded?.(event.callId);
      }
    });
    // A push can launch the app into a ringing (or already answered) call.
    void Promise.resolve()
      .then(() => (disposed ? [] : incoming.takeIncomingCalls()))
      .then((calls) => {
        if (!disposed) calls.forEach(handle);
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      refresh.current = null;
      unsubscribe();
      for (const id of pending.keys()) forget(id);
      for (const timer of watchers.values()) clearInterval(timer);
      for (const callId of preparations) release(callId);
      watchers.clear();
    };
  }, [callAdapter, incoming]);
}

/**
 * The PushKit token agent calls ring this phone with, kept current. Null where
 * the platform cannot ring the app, or until iOS issues one.
 */
export function useNativeVoipToken(callAdapter: NativeCallAdapter | null): string | null {
  const [token, setToken] = useState<string | null>(null);
  useEffect(() => {
    const incoming = callAdapter?.incoming;
    if (!callAdapter || !incoming) return;
    let disposed = false;
    const unsubscribe = callAdapter.subscribe((event) => {
      if (event.type === "voipToken") setToken(event.token);
    });
    void incoming
      .getVoipToken()
      .then((value) => {
        if (!disposed && value) setToken(value);
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [callAdapter]);
  return token;
}
