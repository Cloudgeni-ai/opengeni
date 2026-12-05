/**
 * One attempt's redaction of saved secret values in tool results
 * (docs/secrets.md, "Secret values in tool output").
 *
 * Values this attempt's resolvers deliver are added in memory as they
 * resolve. Values the session resolved elsewhere (earlier turns, the API's
 * browser and computer typing, the tool gateway, `run_on`) are read from the
 * session's stored entries, starting when the attempt starts, and again for
 * any result produced while a call whose arguments carry a reference this
 * attempt's resolvers did not resolve is running or has just returned. Entries are keyed fingerprints, never values, and nothing here is
 * logged.
 */
import { collectReferencesDeep, referenceKey, type SecretResolver } from "@opengeni/contracts";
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

export type SecretOutputRedactionScope = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
};

export class AttemptSecretOutputRedaction implements ToolOutputSecretRedaction {
  readonly redactor: SecretOutputRedactor;
  /** Calls of the explicit plaintext read (`secret_get`), whose results stay as they are. */
  readonly plaintextCallIds = new Set<string>();
  private stored: Promise<void> | null = null;
  /** References this attempt's resolvers delivered (their values are known here). */
  private readonly resolvedKeys = new Set<string>();
  /** Running calls whose arguments carry references, with those references. */
  private readonly running = new Map<ToolOutputSecretRedactionCall, string[]>();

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
    const redactor = this.redactor;
    const resolvedKeys = this.resolvedKeys;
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
        for (const key of values.keys()) resolvedKeys.add(key);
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
    if (keys.length > 0) this.running.set(call, keys);
  }

  private async prepare(call: ToolOutputSecretRedactionCall): Promise<void> {
    if (!this.running.has(call)) this.noteCallStart(call);
    // A reference this attempt's resolvers did not resolve, in this call or
    // in one still running beside it, was resolved elsewhere (the API's
    // browser typing, the tool gateway): its entries are in the database.
    let elsewhere = false;
    for (const keys of this.running.values()) {
      if (keys.some((key) => !this.resolvedKeys.has(key))) {
        elsewhere = true;
        break;
      }
    }
    this.running.delete(call);
    await this.loadStored(elsewhere);
  }

  async redact<T>(value: T, call: ToolOutputSecretRedactionCall): Promise<T> {
    await this.prepare(call);
    return this.redactor.redact(value);
  }

  async redactError(error: unknown, call: ToolOutputSecretRedactionCall): Promise<void> {
    await this.prepare(call);
    if (error instanceof Error) this.redactor.redactError(error);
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
        : redaction.redactKnown(result),
  };
}
