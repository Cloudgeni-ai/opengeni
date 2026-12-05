/**
 * One attempt's redaction of saved secret values in tool results
 * (docs/secrets.md, "Secret values in tool output").
 *
 * Values this attempt's resolvers deliver are added in memory as they
 * resolve. Values the session resolved elsewhere (earlier turns, the API's
 * browser and computer typing, the tool gateway, `run_on`) are read from the
 * session's stored entries before the first tool result, and again after any
 * call whose arguments carried a reference. Entries are keyed fingerprints,
 * never values, and nothing here is logged.
 */
import type { SecretResolver } from "@opengeni/contracts";
import { listSessionSecretRedactions, type Database } from "@opengeni/db";
import type { ToolOutputSecretRedaction, ToolOutputSecretRedactionCall } from "@opengeni/runtime";
import {
  SecretOutputRedactor,
  secretRedactionEntriesFor,
  secretRedactionKeyForWorkspace,
  type SecretRedactionEntry,
} from "@opengeni/vaults";

export type SecretOutputRedactionScope = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
};

function mentionsSecretReference(input: unknown): boolean {
  if (typeof input === "string") return input.includes("{{secret");
  if (input === null || input === undefined || typeof input !== "object") return false;
  try {
    return JSON.stringify(input)?.includes("{{secret") ?? false;
  } catch {
    return false;
  }
}

export class AttemptSecretOutputRedaction implements ToolOutputSecretRedaction {
  readonly redactor: SecretOutputRedactor;
  /** Calls of the explicit plaintext read (`secret_get`), whose results stay as they are. */
  readonly plaintextCallIds = new Set<string>();
  private stored: Promise<void> | null = null;

  constructor(
    db: Database,
    scope: SecretOutputRedactionScope,
    /** The session's stored entries (injectable for tests). */
    private readonly readStored: () => Promise<SecretRedactionEntry[]> = async () =>
      await listSessionSecretRedactions(db, scope),
  ) {
    this.redactor = new SecretOutputRedactor(secretRedactionKeyForWorkspace(scope.workspaceId));
  }

  /** The resolver, with every value it delivers hidden from later tool results. */
  wrapResolver(resolver: SecretResolver): SecretResolver {
    const redactor = this.redactor;
    return {
      get principal() {
        return resolver.principal;
      },
      get enabled() {
        return resolver.enabled;
      },
      async resolve(refs, use) {
        const values = await resolver.resolve(refs, use);
        redactor.add(secretRedactionEntriesFor(redactor.key, values.values()));
        return values;
      },
    };
  }

  /** Reads the session's stored entries: once, or again after earlier reads. */
  private async loadStored(again: boolean): Promise<void> {
    if (this.stored && !again) return await this.stored;
    const previous = this.stored;
    const load = (async () => {
      await previous;
      try {
        this.redactor.add(await this.readStored());
      } catch {
        // Best effort: values this attempt resolved are still hidden.
      }
    })();
    this.stored = load;
    await load;
  }

  private async prepare(call: ToolOutputSecretRedactionCall): Promise<void> {
    // A reference in the arguments may have been resolved outside this
    // worker (the API's browser typing, the tool gateway).
    await this.loadStored(mentionsSecretReference(call.input));
  }

  async redact<T>(value: T, call: ToolOutputSecretRedactionCall): Promise<T> {
    await this.prepare(call);
    return this.redactor.redact(value);
  }

  async redactError(error: unknown, call: ToolOutputSecretRedactionCall): Promise<void> {
    if (!(error instanceof Error)) return;
    await this.prepare(call);
    this.redactor.redactError(error);
  }

  notePlaintextCall(callId: string): void {
    this.plaintextCallIds.add(callId);
  }

  /** Redacts with what is already known, without reading stored entries. */
  redactKnown<T>(value: T): T {
    return this.redactor.redact(value);
  }
}

/** The attempt's redaction, created on first use. */
export function attemptSecretOutputRedaction(
  eventing: { secretOutputRedaction: AttemptSecretOutputRedaction | null },
  db: Database,
  scope: SecretOutputRedactionScope,
): AttemptSecretOutputRedaction {
  return (eventing.secretOutputRedaction ??= new AttemptSecretOutputRedaction(db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    sessionId: scope.sessionId,
  }));
}

/**
 * Tool output events with what the attempt already knows redacted: the
 * output was redacted when the tool returned it, and this keeps the event
 * the same where an event shows a retained copy of the result (an MCP
 * result kept out of band).
 */
export function redactedToolOutputEvents<E extends { type: string; payload: unknown }>(
  events: E[],
  redaction: AttemptSecretOutputRedaction | null,
): E[] {
  if (!redaction || redaction.redactor.size === 0) return events;
  let changed = false;
  const next = events.map((event) => {
    if (event.type !== "agent.toolCall.output") return event;
    const id = (event.payload as { id?: unknown } | null)?.id;
    if (typeof id === "string" && redaction.plaintextCallIds.has(id)) return event;
    const payload = redaction.redactKnown(event.payload);
    if (payload === event.payload) return event;
    changed = true;
    return { ...event, payload };
  });
  return changed ? next : events;
}
