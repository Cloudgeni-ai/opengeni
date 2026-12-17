/**
 * One attempt's redaction of saved secret values in tool results
 * (docs/secrets.md, "Secret values in tool output").
 *
 * Values this attempt's resolvers deliver are added in memory as they
 * resolve. Values the session resolved elsewhere (earlier turns, the API's
 * browser and computer typing, `run_on`) are read from the
 * session's stored entries, starting when the attempt starts, and again for
 * any result produced while a call whose arguments carry a reference this
 * attempt's resolvers did not resolve during that call is running or has
 * returned since the last read (including a Codemode program's own calls).
 * A reference resolved here before the call started doesn't count: its value
 * may have changed since (a rotated password typed through the API). Nor does
 * one that another call carried while this one ran: that call's resolution
 * could be the one seen here.
 * Entries are keyed fingerprints, never values, and nothing here is logged.
 */
import { createHash } from "node:crypto";
import {
  collectReferencesDeep,
  referenceKey,
  ToolGatewayResult,
  type SecretResolver,
} from "@opengeni/contracts";
import { listSessionSecretRedactions, type Database } from "@opengeni/db";
import type {
  NormalizeSdkEventOptions,
  ToolOutputSecretRedaction,
  ToolOutputSecretRedactionCall,
} from "@opengeni/runtime";
import {
  SecretOutputRedactor,
  secretRedactionEntriesFor,
  secretRedactionKeyForWorkspace,
  type SecretRedactionEntry,
} from "@opengeni/vaults";

/** How long a call that never returned keeps later results reading stored entries. */
const STALE_RUNNING_CALL_MS = 10 * 60_000;

// The SDK parses a fresh copy. Only a byte-identical result of the same
// invocation is already checked. Unserializable values need the normal pass.
function retainedDigest(value: unknown, beforeGateway = false): string | undefined {
  try {
    // The gateway orders known envelope and block fields by schema. The
    // retained copy has already passed through this parse at the SDK boundary.
    const normalized = beforeGateway ? ToolGatewayResult.parse(value) : value;
    return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
  } catch {
    return undefined;
  }
}

export type SecretOutputRedactionScope = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
};

export class AttemptSecretOutputRedaction implements ToolOutputSecretRedaction {
  readonly redactor: SecretOutputRedactor;
  /** Calls of the explicit plaintext read (`secret_get`), whose results stay as they are. */
  readonly plaintextCallIds = new Set<string>();
  // Attempt-local, bounded even for abandoned calls. Never retain the payload.
  private readonly pendingMcp = new Map<string, string>();
  private stored: Promise<void> | null = null;
  /** Counts this attempt's resolutions, so each call knows which came after it started. */
  private resolveSeq = 0;
  /** References this attempt's resolvers delivered, with the sequence of their latest delivery. */
  private readonly resolvedAt = new Map<string, number>();
  /**
   * Running calls whose arguments carry references: those references, when
   * the call started, and which of them another call carried meanwhile.
   */
  private readonly running = new Map<
    ToolOutputSecretRedactionCall,
    { keys: string[]; startedAt: number; startSeq: number; shared: Set<string> }
  >();
  /** A call returned without a result here, after a reference was resolved elsewhere. */
  private pendingReload = false;

  constructor(
    db: Database,
    scope: SecretOutputRedactionScope,
    /** The session's stored entries (injectable for tests). */
    private readonly readStored: () => Promise<SecretRedactionEntry[]> = async () =>
      await listSessionSecretRedactions(db, scope),
  ) {
    this.redactor = new SecretOutputRedactor(secretRedactionKeyForWorkspace(scope.workspaceId));
    // Start reading now, so the first tool result rarely waits for it.
    void this.loadStored(false);
  }

  /** The resolver, with every value it delivers hidden from later tool results. */
  wrapResolver(resolver: SecretResolver): SecretResolver {
    return {
      get principal() {
        return resolver.principal;
      },
      get enabled() {
        return resolver.enabled;
      },
      resolve: async (refs, use) => {
        const values = await resolver.resolve(refs, use);
        this.redactor.add(secretRedactionEntriesFor(this.redactor.key, values.values()));
        const seq = ++this.resolveSeq;
        for (const key of values.keys()) this.resolvedAt.set(key, seq);
        return values;
      },
    };
  }

  /** Reads the session's stored entries: once, or again after earlier reads. */
  private async loadStored(again: boolean): Promise<void> {
    if (this.stored && !again) return await this.stored;
    const previous = this.stored;
    const load: Promise<void> = (previous ?? Promise.resolve()).then(
      async () => await this.read(load),
    );
    this.stored = load;
    await load;
  }

  private async read(load: Promise<void>): Promise<void> {
    try {
      this.redactor.add(await this.readStored());
    } catch {
      // Best effort: values this attempt resolved are still hidden, and the
      // next result reads again (unless a newer read already replaced this one).
      if (this.stored === load) this.stored = null;
    }
  }

  /** References in a call's arguments, by key. */
  private referenceKeys(input: unknown): string[] {
    try {
      return collectReferencesDeep(input).map(referenceKey);
    } catch {
      return [];
    }
  }

  noteCallStart(call: ToolOutputSecretRedactionCall): void {
    const keys = this.referenceKeys(call.input);
    if (keys.length > 0) this.track(call, keys, this.resolveSeq);
  }

  private track(call: ToolOutputSecretRedactionCall, keys: string[], startSeq: number): void {
    const shared = new Set<string>();
    for (const [other, entry] of this.running) {
      if (other === call) continue;
      for (const key of keys) {
        if (entry.keys.includes(key)) {
          shared.add(key);
          entry.shared.add(key);
        }
      }
    }
    this.running.set(call, { keys, startedAt: Date.now(), startSeq, shared });
  }

  /**
   * Whether this attempt resolved every key after the call started, with no
   * other call carrying it meanwhile (so the call's own values are known here).
   */
  private resolvedDuring(entry: { keys: string[]; startSeq: number; shared: Set<string> }) {
    return entry.keys.every(
      (key) => !entry.shared.has(key) && (this.resolvedAt.get(key) ?? -1) > entry.startSeq,
    );
  }

  noteCallEnd(call: ToolOutputSecretRedactionCall): void {
    // A call dropped as stale while it ran (or never noted) still counts when
    // it ends, as resolved elsewhere.
    const running = this.running.get(call);
    this.running.delete(call);
    const keys = running?.keys ?? this.referenceKeys(call.input);
    if (keys.length > 0 && !(running && this.resolvedDuring(running))) {
      this.pendingReload = true;
    }
  }

  private async prepare(call: ToolOutputSecretRedactionCall): Promise<void> {
    // A reference this attempt's resolvers did not resolve during the call,
    // in this call or in one still running beside it, was resolved elsewhere
    // (the API's browser typing, `run_on`): its entries are in the database.
    // A call that was never noted counts as resolved elsewhere.
    if (!this.running.has(call)) {
      const keys = this.referenceKeys(call.input);
      if (keys.length > 0) this.track(call, keys, Infinity);
    }
    // A call that never returned (abandoned with its turn) stops counting
    // after a while, so later results don't read the entries every time.
    const staleBefore = Date.now() - STALE_RUNNING_CALL_MS;
    let elsewhere = this.pendingReload;
    this.pendingReload = false;
    for (const [running, entry] of this.running) {
      if (running !== call && entry.startedAt < staleBefore) {
        this.running.delete(running);
        continue;
      }
      if (!elsewhere && !this.resolvedDuring(entry)) elsewhere = true;
    }
    this.running.delete(call);
    await this.loadStored(elsewhere);
  }

  async redact<T>(value: T, call: ToolOutputSecretRedactionCall): Promise<T> {
    await this.prepare(call);
    const result = this.redactor.redact(value);
    if (call.sourceCallId) {
      const digest = retainedDigest(result, true);
      this.pendingMcp.delete(call.sourceCallId);
      if (digest) this.pendingMcp.set(call.sourceCallId, digest);
      if (this.pendingMcp.size > 256) this.pendingMcp.delete(this.pendingMcp.keys().next().value!);
    }
    return result;
  }

  async redactError(error: unknown, call: ToolOutputSecretRedactionCall): Promise<unknown> {
    await this.prepare(call);
    return this.redactor.redactError(error);
  }

  notePlaintextCall(callId: string): void {
    this.plaintextCallIds.add(callId);
  }

  inputCarriesMarker(call: ToolOutputSecretRedactionCall): boolean {
    if (this.redactor.size === 0) return false;
    let found = false;
    const visit = (value: unknown, depth: number): void => {
      if (found || depth > 32) return;
      if (typeof value === "string") {
        found = this.redactor.hasKnownMarker(value);
      } else if (Array.isArray(value)) {
        for (const each of value) visit(each, depth + 1);
      } else if (value && typeof value === "object") {
        for (const each of Object.values(value)) visit(each, depth + 1);
      }
    };
    visit(call.input, 0);
    return found;
  }

  /** Keep the existing attempt-local saved-value check, never re-run format detection. */
  redactPendingCommand<T extends { summary: string; output: string | null; notice: string | null }>(
    result: T,
  ): T {
    if (!this.redactor.size) return result;
    return {
      ...result,
      summary: this.redactor.redactSavedText(result.summary),
      output: result.output === null ? null : this.redactor.redactSavedText(result.output),
      notice: result.notice === null ? null : this.redactor.redactSavedText(result.notice),
    };
  }

  /** Redacts with what is already known, without reading stored entries. */
  redactKnown<T>(value: T, callId: string | null = null): T {
    if (
      callId &&
      this.pendingMcp.has(callId) &&
      this.pendingMcp.get(callId) === retainedDigest(value)
    ) {
      this.pendingMcp.delete(callId);
      return value;
    }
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
 * Event options that hide saved secret values in a retained MCP result, the
 * one copy of a result an event can show that is kept out of band. A tool's
 * own result was redacted when the tool returned it (the event shows those
 * same bytes); a retained copy normally is too, and this covers a server
 * that retains it outside the attempt's tools. `secret_get` stays as it is.
 */
export function withRetainedResultRedaction(
  redaction: AttemptSecretOutputRedaction | null,
  options: NormalizeSdkEventOptions,
): NormalizeSdkEventOptions {
  if (!redaction) return options;
  return {
    ...options,
    retainedResultTransform: (result: unknown, callId: string | null) =>
      callId !== null && redaction.plaintextCallIds.has(callId)
        ? result
        : redaction.redactKnown(result, callId),
  };
}
