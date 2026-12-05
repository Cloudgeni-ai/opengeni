import { describe, expect, test } from "bun:test";
import {
  parseSecretReference,
  type ResolvedSecretValue,
  type SecretResolver,
} from "@opengeni/contracts";
import type { Database } from "@opengeni/db";
import {
  SecretOutputRedactor,
  secretRedactionEntriesFor,
  secretRedactionKeyForWorkspace,
  type SecretRedactionEntry,
} from "@opengeni/vaults";
import {
  AttemptSecretOutputRedaction,
  redactedToolOutputEvents,
} from "../src/activities/agent-turn/secret-output-redaction";

const OPEN = "{{";
const SCOPE = { accountId: "acct", workspaceId: "ws-redaction-test", sessionId: "sess" };
const ATTEMPT_VALUE = "attempt-fixture-value-7c2e91";
const STORED_VALUE = "stored-fixture-value-04d8aa";

function resolved(itemName: string, value: string): ResolvedSecretValue {
  return {
    key: itemName,
    reference: parseSecretReference(`${OPEN}secret:${itemName}}}`)!,
    source: "opengeni",
    vaultId: "v",
    vaultName: "Vault",
    itemId: itemName,
    itemName,
    fieldId: "f",
    fieldName: "password",
    fieldKind: "concealed",
    version: 1,
    material: { type: "text", value },
  } as ResolvedSecretValue;
}

function storedEntries(): SecretRedactionEntry[] {
  const key = secretRedactionKeyForWorkspace(SCOPE.workspaceId);
  return secretRedactionEntriesFor(key, [resolved("Stored", STORED_VALUE)]);
}

function resolverFor(value: ResolvedSecretValue): SecretResolver {
  return {
    principal: { kind: "attempt" } as unknown as SecretResolver["principal"],
    enabled: true,
    resolve: async () => new Map([[value.key, value]]),
  };
}

const call = (input: unknown) => ({ toolName: "exec_command", callId: "c1", input });

describe("attempt secret output redaction", () => {
  test("hides values the attempt resolves and values the session stored", async () => {
    let reads = 0;
    const redaction = new AttemptSecretOutputRedaction({} as Database, SCOPE, async () => {
      reads += 1;
      return storedEntries();
    });
    const resolver = redaction.wrapResolver(resolverFor(resolved("Attempt", ATTEMPT_VALUE)));
    await resolver.resolve([], { surface: "shell", toolName: "exec_command" });

    const output = await redaction.redact(
      { output: `a=${ATTEMPT_VALUE} b=${STORED_VALUE}` },
      call({ cmd: "env" }),
    );
    expect(output.output).toBe(
      "a=[redacted secret: Attempt/password] b=[redacted secret: Stored/password]",
    );
    expect(reads).toBe(1);

    // Stored entries are read once, and again only after a call that names a reference.
    await redaction.redact("x", call({ cmd: "ls" }));
    expect(reads).toBe(1);
    await redaction.redact("x", call({ cmd: `echo ${OPEN}secret:Stored}}` }));
    expect(reads).toBe(2);
  });

  test("redacts errors in place and survives a failed stored read", async () => {
    const redaction = new AttemptSecretOutputRedaction({} as Database, SCOPE, async () => {
      throw new Error("db down");
    });
    await redaction
      .wrapResolver(resolverFor(resolved("Attempt", ATTEMPT_VALUE)))
      .resolve([], { surface: "shell", toolName: "exec_command" });
    const error = new Error(`failed with ${ATTEMPT_VALUE}`);
    await redaction.redactError(error, call({}));
    expect(error.message).toBe("failed with [redacted secret: Attempt/password]");
    expect(error.stack ?? "").not.toContain(ATTEMPT_VALUE);
  });

  test("tool output events are redacted except explicit plaintext reads", () => {
    const redaction = new AttemptSecretOutputRedaction({} as Database, SCOPE, async () => []);
    redaction.redactor.add(storedEntries());
    redaction.notePlaintextCall("plain");
    const events = [
      { type: "agent.toolCall.output", payload: { id: "c1", output: `v=${STORED_VALUE}` } },
      { type: "agent.toolCall.output", payload: { id: "plain", output: STORED_VALUE } },
      { type: "agent.message.delta", payload: { text: STORED_VALUE } },
    ];
    const next = redactedToolOutputEvents(events, redaction);
    expect(next[0]!.payload).toEqual({ id: "c1", output: "v=[redacted secret: Stored/password]" });
    expect(next[1]).toBe(events[1]!);
    expect(next[2]).toBe(events[2]!);
    // Nothing known: the same array comes back.
    const empty = new AttemptSecretOutputRedaction({} as Database, SCOPE, async () => []);
    expect(redactedToolOutputEvents(events, empty)).toBe(events);
    expect(redactedToolOutputEvents(events, null)).toBe(events);
    expect(new SecretOutputRedactor(redaction.redactor.key).size).toBe(0);
  });
});
