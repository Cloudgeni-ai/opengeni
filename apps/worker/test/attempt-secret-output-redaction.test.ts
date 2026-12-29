import { describe, expect, setSystemTime, test } from "bun:test";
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
    const echo = call({ cmd: `echo ${OPEN}secret:Attempt}}` });
    redaction.noteCallStart(echo);
    const resolver = redaction.wrapResolver(resolverFor(resolved("Attempt", ATTEMPT_VALUE)));
    await resolver.resolve([], { surface: "shell", toolName: "exec_command" });

    const output = await redaction.redact({ output: `a=${ATTEMPT_VALUE} b=${STORED_VALUE}` }, echo);
    expect(output.output).toBe(
      "a=[redacted secret: Attempt/password] b=[redacted secret: Stored/password]",
    );
    expect(reads).toBe(1);

    // Stored entries are read once (from the start of the attempt), and
    // again only after a call naming a reference resolved elsewhere, or
    // resolved here only before the call started (its value may have changed).
    await redaction.redact("x", call({ cmd: "ls" }));
    expect(reads).toBe(1);
    await redaction.redact("x", call(`{"cmd":"echo ${OPEN}secret:Stored}}"}`));
    expect(reads).toBe(2);
    const again = call({ cmd: `echo ${OPEN}secret:Attempt}}` });
    redaction.noteCallStart(again);
    await redaction.redact("x", again);
    expect(reads).toBe(3);
  });

  test("a reference resolved here before, then rotated and typed elsewhere, reads the entries again", async () => {
    let stored: SecretRedactionEntry[] = [];
    let reads = 0;
    const redaction = new AttemptSecretOutputRedaction({} as Database, SCOPE, async () => {
      reads += 1;
      return stored;
    });
    // exec_command uses Stored's old value, resolved by this attempt.
    const first = call({ cmd: `echo ${OPEN}secret:Stored}}` });
    redaction.noteCallStart(first);
    await redaction
      .wrapResolver(resolverFor(resolved("Stored", ATTEMPT_VALUE)))
      .resolve([], { surface: "shell", toolName: "exec_command" });
    await redaction.redact("ok", first);
    const before = reads;
    // The password is rotated, and the same reference is typed through the
    // API's browser tool, which fingerprints the new value.
    const typing = call({ text: `${OPEN}secret:Stored}}` });
    redaction.noteCallStart(typing);
    stored = storedEntries();
    redaction.noteCallEnd(typing);
    expect(await redaction.redact(`page shows ${STORED_VALUE}`, call({}))).toBe(
      "page shows [redacted secret: Stored/password]",
    );
    expect(reads).toBe(before + 1);
  });

  test("a parallel call resolving the same reference doesn't cover a rotation typed elsewhere", async () => {
    let stored: SecretRedactionEntry[] = [];
    let reads = 0;
    const redaction = new AttemptSecretOutputRedaction({} as Database, SCOPE, async () => {
      reads += 1;
      return stored;
    });
    await redaction.redact("warm", call({}));
    // The browser call (resolved by the API) starts; a shell call beside it
    // resolves the old value here.
    const typing = {
      toolName: "browser_type",
      callId: "b",
      input: { text: `${OPEN}secret:Stored}}` },
    };
    redaction.noteCallStart(typing);
    const shell = {
      toolName: "exec_command",
      callId: "s",
      input: { cmd: `echo ${OPEN}secret:Stored}}` },
    };
    redaction.noteCallStart(shell);
    await redaction
      .wrapResolver(resolverFor(resolved("Stored", ATTEMPT_VALUE)))
      .resolve([], { surface: "shell", toolName: "exec_command" });
    // The API fingerprints the rotated value and the browser call returns.
    stored = storedEntries();
    redaction.noteCallEnd(typing);
    const before = reads;
    expect(await redaction.redact(`page shows ${STORED_VALUE}`, call({}))).toBe(
      "page shows [redacted secret: Stored/password]",
    );
    expect(reads).toBe(before + 1);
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
    expect(await redaction.redactError(`thrown ${ATTEMPT_VALUE}`, call({}))).toBe(
      "thrown [redacted secret: Attempt/password]",
    );
  });

  test("notices a marker this chat showed in a call's input", async () => {
    const redaction = new AttemptSecretOutputRedaction({} as Database, SCOPE, async () =>
      storedEntries(),
    );
    await redaction.redact("warm", call({}));
    const marker = "[redacted secret: Stored/password]";
    expect(redaction.inputCarriesMarker(call({ cmd: `echo '${marker}' > .env` }))).toBe(true);
    expect(redaction.inputCarriesMarker(call({ files: [{ text: `x ${marker}` }] }))).toBe(true);
    expect(redaction.inputCarriesMarker(call({ cmd: "echo '[redacted secret: Other/x]'" }))).toBe(
      false,
    );
    expect(redaction.inputCarriesMarker(call({ cmd: "ls" }))).toBe(false);
  });

  test("a call that never returns stops making later results read the entries", async () => {
    let reads = 0;
    const redaction = new AttemptSecretOutputRedaction({} as Database, SCOPE, async () => {
      reads += 1;
      return [];
    });
    await redaction.redact("warm", call({}));
    const slow = call({ text: `${OPEN}secret:Elsewhere}}` });
    redaction.noteCallStart(slow);
    await redaction.redact("beside it", call({}));
    expect(reads).toBe(2);
    try {
      setSystemTime(new Date(Date.now() + 11 * 60_000));
      await redaction.redact("much later", call({}));
      await redaction.redact("and again", call({}));
      expect(reads).toBe(2);
      // If it does end after all (a long Codemode call), the next result reads once.
      redaction.noteCallEnd(slow);
      await redaction.redact("after it ended", call({}));
      await redaction.redact("and again", call({}));
      expect(reads).toBe(3);
    } finally {
      setSystemTime();
    }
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

  test("a Codemode call's reference resolved elsewhere makes the next result read again", async () => {
    let stored: SecretRedactionEntry[] = [];
    let reads = 0;
    const redaction = new AttemptSecretOutputRedaction({} as Database, SCOPE, async () => {
      reads += 1;
      return stored;
    });
    await redaction.redact("warm", call({}));
    // A program's own call: noted at its start and end, never redacted here.
    const programCall = call({ token: `${OPEN}secret:Stored}}` });
    redaction.noteCallStart(programCall);
    stored = storedEntries();
    redaction.noteCallEnd(programCall);
    // The exec_command running the program prints the value afterwards.
    expect(await redaction.redact(`printed ${STORED_VALUE}`, call({}))).toBe(
      "printed [redacted secret: Stored/password]",
    );
    expect(reads).toBe(2);
    await redaction.redact("x", call({}));
    expect(reads).toBe(2);
    // A call whose references this attempt resolved itself needs no read.
    const ownCall = call({ token: `${OPEN}secret:Own}}` });
    redaction.noteCallStart(ownCall);
    const own = resolved("Own", ATTEMPT_VALUE);
    await redaction
      .wrapResolver(resolverFor(own))
      .resolve([], { surface: "shell", toolName: "exec_command" });
    redaction.noteCallEnd(ownCall);
    await redaction.redact("y", call({}));
    expect(reads).toBe(2);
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

  test("a hostile output neither holds up the process nor shows unchecked text", async () => {
    // A pasted value and an output made to look like it at every position.
    const value = `${"a".repeat(4_000)}b`;
    const redaction = new AttemptSecretOutputRedaction({} as Database, SCOPE, async () =>
      Array.from({ length: 30 }, (_, i) => resolved(`Paste ${i}`, `${"a".repeat(i)}${value}`))
        .flatMap((each) =>
          secretRedactionEntriesFor(secretRedactionKeyForWorkspace(SCOPE.workspaceId), [each]),
        )
        // As read from the database, where the fast whole-value hash is absent.
        .map((entry) => ({ ...entry, whole: undefined })),
    );
    let last = performance.now();
    let longest = 0;
    const seen = () => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    };
    const timer = setInterval(seen, 5);
    const hostile = `${"a".repeat(3_999)}c`.repeat(250);
    const outputs = await Promise.all(
      [1, 2, 3].map((n) => redaction.redact({ n, output: `${hostile} ${value}` }, call({}))),
    );
    seen();
    clearInterval(timer);
    expect(longest).toBeLessThan(750);
    for (const [index, { n, output }] of outputs.entries()) {
      expect(n).toBe(index + 1);
      expect(output).not.toContain(value);
    }
    // The next output has the whole limit again.
    expect(await redaction.redact("fine", call({}))).toBe("fine");
  }, 60_000);

  test("command results delivered together are redacted, or stay the same object", async () => {
    const redaction = new AttemptSecretOutputRedaction({} as Database, SCOPE, async () => []);
    await redaction
      .wrapResolver(resolverFor(resolved("Attempt", ATTEMPT_VALUE)))
      .resolve([], { surface: "shell", toolName: "exec_command" });
    const plain = [{ output: "ok" }, { output: "done" }];
    expect(await redaction.redactDelivered(plain)).toBe(plain);
    expect(await redaction.redactDelivered([...plain, { output: ATTEMPT_VALUE }])).toEqual([
      ...plain,
      { output: "[redacted secret: Attempt/password]" },
    ]);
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
