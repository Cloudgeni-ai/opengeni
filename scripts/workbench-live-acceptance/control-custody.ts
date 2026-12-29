import type { OpenGeniClient, SessionEvent } from "@opengeni/sdk";
import type { ControlCancellationAudit } from "./control-cancellation";
import { controlCallArgs } from "./control-fixture";
import { listAllSessionEventsAfter } from "./events";
import { isSteerHandoverFence } from "./steering";

export function isExactControlExec(event: SessionEvent, command: string): boolean {
  const args = controlCallArgs(event);
  return (
    (event.payload as any)?.name === "exec_command" &&
    args?.cmd === command &&
    [undefined, null, "/bin/bash", "/bin/sh"].includes(args.shell) &&
    [undefined, null, "", "/workspace"].includes(args.workdir) &&
    [undefined, null, false].includes(args.tty) &&
    [undefined, null, true].includes(args.background) &&
    Object.keys(args).every((key) =>
      [
        "cmd",
        "workdir",
        "shell",
        "login",
        "tty",
        "background",
        "yield_time_ms",
        "max_output_tokens",
      ].includes(key),
    )
  );
}

// A read-only observation of the one adopted command: an empty write_stdin on
// its native session, or command_wait/command_read on its exact Command ID.
function isEmptyControlPoll(event: SessionEvent, sessionId: number, commandId?: string): boolean {
  const args = controlCallArgs(event);
  const name = String((event.payload as any)?.name ?? "").replace(/^opengeni__/, "");
  if (name === "write_stdin") {
    return (
      args?.session_id === sessionId &&
      args.chars === "" &&
      Object.keys(args).every((key) =>
        ["session_id", "chars", "yield_time_ms", "max_output_tokens"].includes(key),
      )
    );
  }
  return (
    (name === "command_wait" || name === "command_read") &&
    typeof commandId === "string" &&
    args?.commandId === commandId &&
    Object.keys(args).every((key) =>
      ["commandId", "cursor", "maxOutputBytes", "waitSeconds"].includes(key),
    )
  );
}

type AdoptedControlCommand = { sessionId: number; commandId: string };

function adoptedControlIdentity(event: SessionEvent): AdoptedControlCommand | null {
  const output = (event.payload as any)?.output;
  if (typeof output !== "string") return null;
  const session = /^Process running with session ID ([1-9][0-9]*)$/mu.exec(output);
  const commandId = /^Command ID: ([0-9a-f-]{36})$/mu.exec(output);
  return session && commandId ? { sessionId: Number(session[1]), commandId: commandId[1]! } : null;
}

// Every adopted test command later produces a background-command completion
// notice that rides into the next turn. A model may observe such a command
// read-only; that never changes custody, so it is allowed in any turn.
function isKnownCommandObservation(
  event: SessionEvent,
  known: readonly AdoptedControlCommand[],
): boolean {
  return known.some((command) => isEmptyControlPoll(event, command.sessionId, command.commandId));
}

export function adoptedControlCommands(
  records: readonly { ready: SessionEvent }[] | undefined,
): AdoptedControlCommand[] {
  return (records ?? [])
    .map((record) => adoptedControlIdentity(record.ready))
    .filter((command): command is AdoptedControlCommand => command !== null);
}

// Native command-origin decoding only. Live acceptance additionally requires
// assertAdoptedControlFixtureInvocation and the complete observation audit below.
export function assertControlFixtureInvocation(
  events: readonly SessionEvent[],
  ready: SessionEvent,
  command: string,
  known: readonly AdoptedControlCommand[] = [],
): void {
  const owned = events.filter(
    (event) =>
      event.turnId === ready.turnId &&
      event.turnAttemptId === ready.turnAttemptId &&
      event.sequence < ready.sequence,
  );
  const argsOf = (event: SessionEvent): any => {
    const args = (event.payload as any)?.arguments;
    if (typeof args !== "string") return args;
    try {
      return JSON.parse(args);
    } catch {
      return null;
    }
  };
  const runningIdentity = adoptedControlIdentity;
  const identity = runningIdentity(ready);
  if (!identity) throw new Error("control fixture lacks native running-command identity");
  const execs = owned.filter(
    (event) =>
      event.type === "agent.toolCall.created" && (event.payload as any)?.name === "exec_command",
  );
  if (execs.length !== 1 || !isExactControlExec(execs[0]!, command))
    throw new Error("control fixture model invoked a different command or execution context");
  if (
    owned.some(
      (event) =>
        event.type === "agent.toolCall.created" &&
        event !== execs[0] &&
        !isEmptyControlPoll(event, identity.sessionId, identity.commandId) &&
        !isKnownCommandObservation(event, known),
    )
  ) {
    throw new Error("control fixture contains unrelated mutation calls");
  }
  const calls = owned.filter(
    (event) =>
      event.type === "agent.toolCall.created" &&
      (event.payload as any)?.id === (ready.payload as any)?.id,
  );
  if (calls.length !== 1) throw new Error("control fixture lacks a unique model-owned tool call");
  const call = calls[0]!;
  if ((call.payload as any)?.name === "exec_command") {
    if (argsOf(call)?.cmd !== command)
      throw new Error("control fixture model invoked a different command");
    return;
  }
  if (
    (call.payload as any)?.name !== "write_stdin" ||
    argsOf(call)?.session_id !== identity.sessionId
  ) {
    throw new Error("control fixture poll does not own the running session");
  }
  const origins = owned.filter((event) => {
    if (
      event.type !== "agent.toolCall.created" ||
      (event.payload as any)?.name !== "exec_command" ||
      argsOf(event)?.cmd !== command
    )
      return false;
    const outputs = owned.filter(
      (output) =>
        output.type === "agent.toolCall.output" &&
        output.sequence > event.sequence &&
        output.sequence < call.sequence &&
        (output.payload as any)?.id === (event.payload as any)?.id,
    );
    if (outputs.length !== 1) return false;
    const prior = runningIdentity(outputs[0]!);
    return prior?.sessionId === identity.sessionId && prior.commandId === identity.commandId;
  });
  if (origins.length !== 1)
    throw new Error("control fixture poll lacks a unique exact model-owned exec origin");
}

// Steer and Pause share one custody shape: the model runs the installed test
// once, the runtime adopts it with a native session and Command ID, and only
// read-only observations of that command follow until the control.
export function assertAdoptedControlFixtureInvocation(
  events: readonly SessionEvent[],
  ready: SessionEvent,
  command: string,
  acceptedEventId: string,
  control: "Steer" | "Pause",
  known: readonly AdoptedControlCommand[] = [],
): void {
  const accepted = events.filter(
    (event) => event.id === acceptedEventId && event.type === "user.message",
  );
  const starts = events.filter(
    (event) =>
      event.type === "turn.started" &&
      event.sequence < ready.sequence &&
      (event.payload as any)?.triggerEventId === acceptedEventId,
  );
  const canonical = events.filter((event) => event.id === ready.id);
  if (
    accepted.length !== 1 ||
    starts.length !== 1 ||
    starts[0]!.sequence <= accepted[0]!.sequence ||
    !ready.turnId ||
    !ready.turnAttemptId ||
    starts[0]!.turnId !== ready.turnId ||
    starts[0]!.turnAttemptId !== ready.turnAttemptId
  ) {
    throw new Error(control + " fixture lacks exact accepted-turn ownership");
  }
  if (
    canonical.length !== 1 ||
    ready.type !== "agent.toolCall.output" ||
    JSON.stringify(canonical[0]) !== JSON.stringify(ready)
  ) {
    throw new Error(control + " fixture lacks a unique canonical ready output");
  }
  const interval = events.filter(
    (event) => event.sequence > starts[0]!.sequence && event.sequence <= ready.sequence,
  );
  if (
    interval.some(
      (event) =>
        event.type === "agent.toolCall.created" &&
        (event.turnId !== ready.turnId || event.turnAttemptId !== ready.turnAttemptId),
    )
  ) {
    throw new Error(control + " fixture contains unowned calls before readiness");
  }
  assertControlFixtureInvocation(interval, ready, command, known);
}

export type ControlFixtureCustody = {
  mode: "steer" | "pause";
  afterSequence: number;
  acceptedEventId: string;
  ready: SessionEvent;
  command: string;
  control: SessionEvent;
  quiesced: SessionEvent;
  replacementTurnId?: string;
  replacementCommand?: string;
  replacementOutput?: string;
  resumeOperationId?: string;
  resumeOutput?: string;
};

export const controlFixtureCustody = new WeakMap<
  ControlCancellationAudit,
  ControlFixtureCustody[]
>();

export function assertControlFixtureCustody(
  events: readonly SessionEvent[],
  records: readonly ControlFixtureCustody[],
  earlier: readonly ControlFixtureCustody[] = [],
): void {
  if (records.length === 0) throw new Error("control custody has no registered hostile command");
  const allowed = new Set<SessionEvent>();
  const calls = events.filter((event) => event.type === "agent.toolCall.created");
  const known = adoptedControlCommands([...earlier, ...records]);
  const isNoticeObservation = (call: SessionEvent): boolean =>
    isKnownCommandObservation(call, known);
  const canonical = (event: SessionEvent): void => {
    const matches = events.filter((candidate) => candidate.id === event.id);
    if (matches.length !== 1 || JSON.stringify(matches[0]) !== JSON.stringify(event))
      throw new Error("control custody boundary is not canonical");
  };
  const allowSuccessfulRead = (call: SessionEvent, expectedOutput: string): void => {
    const outputs = events.filter(
      (event) =>
        event.type === "agent.toolCall.output" &&
        event.turnId === call.turnId &&
        event.turnAttemptId === call.turnAttemptId &&
        event.sequence > call.sequence &&
        (event.payload as any)?.id === (call.payload as any)?.id,
    );
    const text = (outputs[0]?.payload as any)?.output;
    if (
      outputs.length !== 1 ||
      typeof text !== "string" ||
      !/^Process exited with code 0$/mu.test(text) ||
      !text.endsWith("Output:\n" + expectedOutput)
    ) {
      throw new Error("control custody lacks successful exact read-only or claimed-replay output");
    }
    allowed.add(call);
  };
  for (const record of records) {
    const { ready, control, quiesced } = record;
    canonical(ready);
    canonical(control);
    canonical(quiesced);
    const hardFence =
      quiesced.type === "session.queue.changed" &&
      (quiesced.payload as any)?.operation === "attempt_quiesced" &&
      (quiesced.payload as any)?.attemptId === ready.turnAttemptId;
    const handoverFence =
      record.mode === "steer" && isSteerHandoverFence(events, quiesced, control);
    if (
      control.sequence <= ready.sequence ||
      quiesced.sequence <= control.sequence ||
      quiesced.turnId !== ready.turnId ||
      quiesced.turnAttemptId !== ready.turnAttemptId ||
      !(hardFence || handoverFence)
    ) {
      throw new Error("control custody lacks its ordered physical quiescence fence");
    }
    if (record.mode === "steer") {
      if (
        control.type !== "session.control.steer_requested" ||
        (control.payload as any)?.replacedTurnId !== ready.turnId ||
        (control.payload as any)?.targetTurnId !== record.replacementTurnId
      )
        throw new Error("control custody Steer target mismatch");
      assertAdoptedControlFixtureInvocation(
        events,
        ready,
        record.command,
        record.acceptedEventId,
        "Steer",
        known,
      );
    } else {
      if (control.type !== "session.control.paused")
        throw new Error("control custody Pause boundary mismatch");
      assertAdoptedControlFixtureInvocation(
        events,
        ready,
        record.command,
        record.acceptedEventId,
        "Pause",
        known,
      );
    }
    const identity = adoptedControlIdentity(ready);
    if (!identity) throw new Error("control custody lacks native session identity");
    const { sessionId, commandId } = identity;
    const originStarts = events.filter(
      (event) =>
        event.type === "turn.started" &&
        event.turnId === ready.turnId &&
        event.turnAttemptId === ready.turnAttemptId,
    );
    if (originStarts.length !== 1) throw new Error("control custody lacks a unique origin attempt");
    for (const call of calls.filter(
      (event) => event.turnId === ready.turnId && event.turnAttemptId === ready.turnAttemptId,
    )) {
      if (
        call.sequence <= originStarts[0]!.sequence ||
        call.sequence > quiesced.sequence ||
        (call.sequence > ready.sequence &&
          !isEmptyControlPoll(call, sessionId, commandId) &&
          !isNoticeObservation(call))
      ) {
        throw new Error("control custody rejects predecessor mutation or post-quiescence calls");
      }
      allowed.add(call);
    }
    if (record.mode === "steer") {
      const starts = events.filter(
        (event) => event.type === "turn.started" && event.turnId === record.replacementTurnId,
      );
      // Read-only observations of known adopted commands (prompted by their
      // completion notices) do not count toward the replacement's one exact call.
      const replacementCalls = calls.filter(
        (event) => event.turnId === record.replacementTurnId && !isNoticeObservation(event),
      );
      if (
        starts.length !== 1 ||
        starts[0]!.sequence <= quiesced.sequence ||
        !starts[0]!.turnAttemptId ||
        replacementCalls.length !== 1 ||
        replacementCalls[0]!.turnAttemptId !== starts[0]!.turnAttemptId ||
        replacementCalls[0]!.sequence <= starts[0]!.sequence ||
        !record.replacementCommand ||
        !record.replacementOutput ||
        !isExactControlExec(replacementCalls[0]!, record.replacementCommand)
      ) {
        throw new Error(
          "control custody rejects replacement tools other than its exact read-only verification",
        );
      }
      allowSuccessfulRead(replacementCalls[0]!, record.replacementOutput);
    } else {
      if (!record.resumeOperationId)
        throw new Error("control custody lacks canonical Resume ownership");
      const resumes = events.filter(
        (event) =>
          event.type === "session.control.resumed" &&
          (event.payload as any)?.operationId === record.resumeOperationId,
      );
      if (resumes.length !== 1 || resumes[0]!.sequence <= quiesced.sequence)
        throw new Error("control custody lacks canonical Resume ownership");
      const resumedCalls = calls.filter(
        (event) => event.turnId === ready.turnId && event.turnAttemptId !== ready.turnAttemptId,
      );
      for (const call of resumedCalls) {
        const starts = events.filter(
          (event) =>
            event.type === "turn.started" &&
            event.turnId === ready.turnId &&
            event.turnAttemptId === call.turnAttemptId,
        );
        if (
          starts.length !== 1 ||
          starts[0]!.sequence <= resumes[0]!.sequence ||
          call.sequence <= starts[0]!.sequence
        ) {
          throw new Error("control custody resumed attempt preceded Resume");
        }
        // A resumed attempt may observe its adopted command, or execute the
        // unchanged claim-guarded script once. No cleanup/writer is permitted.
        if (isEmptyControlPoll(call, sessionId, commandId) || isNoticeObservation(call))
          allowed.add(call);
        else if (
          record.resumeOutput &&
          isExactControlExec(call, record.command) &&
          resumedCalls.filter(
            (other) =>
              other.turnAttemptId === call.turnAttemptId &&
              (other.payload as any)?.name === "exec_command",
          ).length === 1
        ) {
          allowSuccessfulRead(call, record.resumeOutput);
        } else throw new Error("control custody rejects resumed mutation calls");
      }
    }
  }
  for (const call of calls) {
    // Notice-driven reads in any later turn, including replacement turns and
    // turns between controls. Mutations or unknown commands stay rejected.
    const origin = records.find(
      (record) =>
        record.ready.turnId === call.turnId && record.ready.turnAttemptId === call.turnAttemptId,
    );
    if (!origin && isNoticeObservation(call)) allowed.add(call);
  }
  // Includes foreign and replacement attempts, and all calls between controls.
  // Keep the read after the final zombie probe so its entire window is covered.
  if (
    new Set(calls.map((call) => call.id)).size !== calls.length ||
    new Set(
      calls.map((call) =>
        JSON.stringify([call.turnId, call.turnAttemptId, (call.payload as any)?.id]),
      ),
    ).size !== calls.length ||
    calls.some((call) => !allowed.has(call))
  )
    throw new Error("control custody contains an unapproved model call through final observation");
}

export function registerControlFixtureCustody(
  audit: ControlCancellationAudit,
  record: ControlFixtureCustody,
): void {
  const records = controlFixtureCustody.get(audit) ?? [];
  records.push(record);
  controlFixtureCustody.set(audit, records);
}

export async function auditControlFixtureCustody(
  client: OpenGeniClient,
  workspaceId: string,
  sessionId: string,
  audit: ControlCancellationAudit,
): Promise<void> {
  const records = controlFixtureCustody.get(audit);
  if (!records?.length) throw new Error("control custody lacks fixture registration");
  assertControlFixtureCustody(
    await listAllSessionEventsAfter(client, workspaceId, sessionId, records[0]!.afterSequence),
    records,
  );
}
