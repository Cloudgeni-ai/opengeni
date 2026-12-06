import { describe, expect, test } from "bun:test";
import {
  parseSecretReference,
  referenceKey,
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
  withRetainedResultRedaction,
} from "../src/activities/agent-turn/secret-output-redaction";

const OPEN = "{{";
const SCOPE = { accountId: "acct", workspaceId: "ws-redaction-test", sessionId: "sess" };
const ATTEMPT_VALUE = "attempt-fixture-value-7c2e91";
const STORED_VALUE = "stored-fixture-value-04d8aa";

function resolved(itemName: string, value: string): ResolvedSecretValue {
  const reference = parseSecretReference(`${OPEN}secret:${itemName}}}`)!;
  return {
    key: referenceKey(reference),
    reference,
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

    // Stored entries are read once (from the start of the attempt), and
    // again only after a call naming a reference resolved elsewhere.
    await redaction.redact("x", call({ cmd: "ls" }));
    expect(reads).toBe(1);
    await redaction.redact("x", call({ cmd: `echo ${OPEN}secret:Attempt}}` }));
    expect(reads).toBe(1);
    await redaction.redact("x", call(`{"cmd":"echo ${OPEN}secret:Stored}}"}`));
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

  test("a result produced while a reference is resolved elsewhere reads the entries again", async () => {
    let stored: SecretRedactionEntry[] = [];
    let reads = 0;
    const redaction = new AttemptSecretOutputRedaction({} as Database, SCOPE, async () => {
      reads += 1;
      return stored;
    });
    await redaction.redact("warm", call({}));
    // A types a reference in the browser (resolved by the API); B reads the page.
    const typing = call({ text: `${OPEN}secret:Stored}}` });
    redaction.noteCallStart(typing);
    stored = storedEntries();
    const page = await redaction.redact(`textbox: ${STORED_VALUE}`, call({}));
    expect(page).toBe("textbox: [redacted secret: Stored/password]");
    await redaction.redact("typed", typing);
    expect(reads).toBe(3);
    // Nothing running: no further reads.
    await redaction.redact("x", call({}));
    expect(reads).toBe(3);
  });

  test("a failed read is retried by the next result", async () => {
    let fail = true;
    const redaction = new AttemptSecretOutputRedaction({} as Database, SCOPE, async () => {
      if (fail) throw new Error("db down");
      return storedEntries();
    });
    expect(await redaction.redact(STORED_VALUE, call({}))).toBe(STORED_VALUE);
    fail = false;
    expect(await redaction.redact(STORED_VALUE, call({}))).toBe(
      "[redacted secret: Stored/password]",
    );
  });

  test("retained MCP results are redacted except explicit plaintext reads", () => {
    const redaction = new AttemptSecretOutputRedaction({} as Database, SCOPE, async () => []);
    redaction.redactor.add(storedEntries());
    redaction.notePlaintextCall("plain");
    const options = withRetainedResultRedaction(redaction, {});
    const transform = options.retainedResultTransform!;
    expect(transform({ content: [{ type: "text", text: STORED_VALUE }] }, "c1")).toEqual({
      content: [{ type: "text", text: "[redacted secret: Stored/password]" }],
    });
    const plain = { content: [{ type: "text", text: STORED_VALUE }] };
    expect(transform(plain, "plain")).toBe(plain);
    expect(withRetainedResultRedaction(null, {})).toEqual({});
    expect(new SecretOutputRedactor(redaction.redactor.key).size).toBe(0);
  });
});
