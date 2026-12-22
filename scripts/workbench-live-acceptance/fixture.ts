import type { OpenGeniClient, SessionEvent } from "@opengeni/sdk";

export function fixtureSetupScript(marker: string): string {
  const script = String.raw`set -euo pipefail
# opengeni-acceptance-fixture-empty-path-guard-v1
for path in api web web-linked nested; do
  if [ -e "$path" ] || [ -L "$path" ]; then
    printf 'acceptance fixture path already exists: %s\n' "$path" >&2
    exit 1
  fi
done
mkdir -p api web nested/deep/repo
git -C api init -q
git -C api config user.email canary@opengeni.dev
git -C api config user.name "Opengeni Acceptance"
git -C api config commit.gpgsign false
printf 'node_modules/\ndist/\n' > api/.gitignore
printf 'export const marker = "BASE";\nexport const status = 200;\n' > api/server.ts
printf 'tracked but untouched\n' > api/base.txt
printf '#!/bin/sh\necho base\n' > api/run.sh
chmod +x api/run.sh
git -C api add -A
git -C api commit -q -m base
printf 'untracked ${marker}\n' > api/notes.txt
: > api/empty.txt
printf '\000\001\376\377' > api/binary.dat
head -c 307200 /dev/zero | tr '\000' s > api/signed-preview.txt
head -c 6291456 /dev/zero > api/too-large.bin
printf '#!/bin/sh\necho ${marker}\n' > api/run.sh
chmod +x api/run.sh
unicode_path=$(printf 'api/\303\274ber \316\273.txt')
printf 'unicode ${marker}\n' > "$unicode_path"
ln -s server.ts api/server-link.ts
printf 'outside secret must never be captured\n' > '/tmp/opengeni-${marker}'
ln -s '/tmp/opengeni-${marker}' api/external-link
mkdir -p '/tmp/opengeni-dir-${marker}'
ln -s '/tmp/opengeni-dir-${marker}' api/external-dir
mkdir -p api/node_modules api/dist
printf 'ignored dependency residue\n' > api/node_modules/ignored.js
printf 'ignored build residue\n' > api/dist/ignored.js

git -C web init -q
git -C web config user.email canary@opengeni.dev
git -C web config user.name "Opengeni Acceptance"
git -C web config commit.gpgsign false
printf 'console.log("base");\n' > web/app.js
printf 'rename me\n' > web/old-name.txt
printf 'delete me\n' > web/deleted.txt
git -C web add -A
git -C web commit -q -m base
git -C web worktree add -q ../web-linked -b acceptance-linked
printf 'linked ${marker}\n' > web-linked/worktree-marker.txt
git -C web mv old-name.txt renamed.txt
git -C web rm -q deleted.txt
printf 'console.log("staged");\n' > web/app.js
git -C web add app.js
printf 'console.log("staged and unstaged ${marker}");\n' > web/app.js

git -C nested/deep/repo init -q
git -C nested/deep/repo config user.email canary@opengeni.dev
git -C nested/deep/repo config user.name "Opengeni Acceptance"
git -C nested/deep/repo config commit.gpgsign false
printf 'deep base\n' > nested/deep/repo/deep.txt
git -C nested/deep/repo add -A
git -C nested/deep/repo commit -q -m base
printf 'deep ${marker}\n' > nested/deep/repo/deep.txt

printf '%s\n' '${marker}'
git -C api status --porcelain
git -C web status --porcelain
git -C web-linked status --porcelain
git -C nested/deep/repo status --porcelain`;
  return script;
}

// opengeni-harness-owned-model-fixture-v1
const fixtureInspectionCommands = [
  "pwd; rg --files -g AGENTS.md -g server.ts -g '!node_modules' -g '!vendor'",
  "ls -la /workspace/AGENTS.md /workspace/api/AGENTS.md; cat api/server.ts",
] as const;

export function fixturePrompt(marker: string): string {
  return [
    "The acceptance harness has prepared deterministic test repositories in the workspace.",
    "If you need to inspect paths, repository instructions or the initial file before editing, use only these read-only commands (each at most once): " +
      fixtureInspectionCommands.map((command) => JSON.stringify(command)).join(" or ") +
      ". Do not run other preliminary commands.",
    "Use the apply_patch tool to update only api/server.ts: replace the marker BASE with " +
      marker +
      " and status 200 with 204. Preserve the two lines and final newline exactly.",
    "Then run a read-only terminal command: cat api/server.ts. The file must contain the exact marker. Do not use shell writes, regenerate the fixture, commit, or modify other files. Stop after verification.",
  ].join("\n");
}

export async function readFixtureEventPage(
  client: OpenGeniClient,
  workspaceId: string,
  sessionId: string,
  after: number,
) {
  const page = await client.listEventPage(workspaceId, sessionId, {
    after,
    limit: 500,
    mode: "forensic",
    payloadMode: "full",
    direction: "after",
  });
  if (
    page.mode !== "forensic" ||
    page.payloadMode !== "full" ||
    page.direction !== "after" ||
    page.forensicExact !== true ||
    typeof page.hasMore !== "boolean"
  )
    throw new Error("fixture history requires exact full forensic pages");
  let last = after;
  for (const event of page.events) {
    if (!Number.isSafeInteger(event.sequence) || event.sequence <= last)
      throw new Error("fixture history page is not strictly advancing");
    last = event.sequence;
  }
  const nextAfter = page.nextAfter ?? after;
  if (
    !Number.isSafeInteger(nextAfter) ||
    nextAfter < last ||
    (page.hasMore && nextAfter <= after)
  ) {
    throw new Error("fixture history continuation is missing or non-advancing");
  }
  return { ...page, nextAfter };
}

export function assertFixtureModelPatch(
  events: readonly SessionEvent[],
  marker: string,
  acceptedEventId: string,
): void {
  const accepted = events.find(
    (event) => event.id === acceptedEventId && event.type === "user.message",
  );
  if (!accepted) throw new Error("fixture accepted user message is absent from canonical events");
  const started = events.filter(
    (event) =>
      event.type === "turn.started" &&
      event.sequence > accepted.sequence &&
      (event.payload as any)?.triggerEventId === acceptedEventId,
  );
  if (started.length !== 1 || !started[0]!.turnId || !started[0]!.turnAttemptId) {
    throw new Error("fixture model turn identity is absent or ambiguous");
  }
  const turn = started[0]!;
  const owned = events.filter(
    (event) =>
      event.turnId === turn.turnId &&
      event.turnAttemptId === turn.turnAttemptId &&
      event.sequence > turn.sequence,
  );
  const completed = owned.filter((event) => event.type === "turn.completed");
  if (completed.length !== 1) throw new Error("fixture model turn did not complete uniquely");
  // A correct final read is not authorship proof. Permit only bounded, exact
  // read-only inspection before the patch, then the patch and its final read.
  // The read may also be apply_patch's own `then` command, which runs inside
  // the patch call and has no tool-call event of its own; a separate read after
  // it is then optional but still verified. This is not a generic shell-read
  // classifier: every other call still fails.
  const calls = events
    .filter(
      (event) =>
        event.type === "agent.toolCall.created" &&
        event.sequence > turn.sequence &&
        event.sequence < completed[0]!.sequence,
    )
    .sort((a, b) => a.sequence - b.sequence);
  const patchIndexes = calls.flatMap((call, index) =>
    (call.payload as any)?.name === "apply_patch" ? [index] : [],
  );
  const patchIndex = patchIndexes.length === 1 ? patchIndexes[0]! : -1;
  if (
    calls.length < 1 ||
    calls.length > 2 + fixtureInspectionCommands.length ||
    (patchIndex !== -1 && calls.length - patchIndex > 2) ||
    calls.some(
      (call) =>
        call.turnId !== turn.turnId ||
        call.turnAttemptId !== turn.turnAttemptId ||
        typeof (call.payload as any)?.id !== "string" ||
        !(call.payload as any).id,
    ) ||
    new Set(calls.map((call) => (call.payload as any).id)).size !== calls.length
  ) {
    throw new Error("fixture contains extra or unowned mutation-capable calls");
  }
  const argsOf = (call: SessionEvent): any => {
    const args = (call.payload as any)?.arguments;
    if (typeof args !== "string") return args;
    try {
      return JSON.parse(args);
    } catch {
      return null;
    }
  };
  const outputOf = (call: SessionEvent): SessionEvent | undefined => {
    const outputs = events.filter(
      (event) =>
        event.type === "agent.toolCall.output" &&
        event.sequence > call.sequence &&
        event.sequence < completed[0]!.sequence &&
        (event.payload as any)?.id === (call.payload as any)?.id,
    );
    return outputs.length === 1 &&
      outputs[0]!.turnId === turn.turnId &&
      outputs[0]!.turnAttemptId === turn.turnAttemptId
      ? outputs[0]
      : undefined;
  };
  const patch = patchIndex === -1 ? calls.at(-2) : calls[patchIndex]!;
  if (!patch) {
    throw new Error("fixture lacks successful apply_patch proof owned by its accepted model turn");
  }
  const inspections = patchIndex === -1 ? calls.slice(0, -2) : calls.slice(0, patchIndex);
  const reads = patchIndex === -1 ? calls.slice(-1) : calls.slice(patchIndex + 1);
  const inspectedCommands = new Set<string>();
  for (let index = 0; index < inspections.length; index += 1) {
    const inspection = inspections[index]!;
    const args = argsOf(inspection);
    const output = outputOf(inspection);
    const next = inspections[index + 1] ?? patch;
    if (
      (inspection.payload as any)?.name !== "exec_command" ||
      !fixtureInspectionCommands.some((command) => args?.cmd === command) ||
      inspectedCommands.has(args.cmd) ||
      args.shell != null ||
      ![undefined, null, "", "/workspace"].includes(args.workdir) ||
      ![undefined, null, false].includes(args.login) ||
      ![undefined, null, false].includes(args.tty) ||
      !Object.keys(args).every((key) =>
        ["cmd", "workdir", "shell", "login", "tty", "yield_time_ms", "max_output_tokens"].includes(
          key,
        ),
      ) ||
      !output ||
      output.sequence >= next.sequence ||
      typeof (output.payload as any)?.output !== "string" ||
      !/^Process exited with code 0$/mu.test((output.payload as any).output) ||
      /^Process running with session ID|^Command ID:/mu.test((output.payload as any).output)
    ) {
      throw new Error(
        "fixture contains extra or unowned mutation-capable calls: invalid pre-patch inspection",
      );
    }
    inspectedCommands.add(args.cmd);
  }
  const patchArgs = argsOf(patch);
  const patchOutput = outputOf(patch);
  const before = 'export const marker = "BASE";\nexport const status = 200;\n';
  const expected = 'export const marker = "' + marker + '";\nexport const status = 204;\n';
  const verifiedRead = (result: unknown): boolean =>
    typeof result === "string" &&
    /^Process exited with code 0$/mu.test(result) &&
    result.endsWith("Output:\n" + expected);
  // `then` is the patch call's own verification read: exactly the fixture's
  // read command, run after the patch applied, with its exec result appended
  // after the runtime's `then:` header (packages/runtime/src/apply-patch-then.ts).
  // A not-run note ("then: not run ...") never matches this prefix.
  const readCommands = ["cat api/server.ts", "cat /workspace/api/server.ts"];
  const hasThen = patchArgs != null && Object.hasOwn(patchArgs, "then");
  const thenPrefix = "Patch applied.\n\nthen:\n";
  const patchResult = (patchOutput?.payload as any)?.output;
  const patchApplied =
    typeof patchResult === "string" &&
    (hasThen
      ? patchResult.startsWith("Patch applied.\n\nthen:")
      : patchResult === "Patch applied.");
  const thenValid =
    hasThen &&
    readCommands.includes(patchArgs.then) &&
    typeof patchResult === "string" &&
    patchResult.startsWith(thenPrefix) &&
    verifiedRead(patchResult.slice(thenPrefix.length));
  // Parse the bounded two-line patch grammar. Filenames in hunk content,
  // additions/deletions/moves, extra targets, and partial/context-only edits
  // cannot attest the requested transition. Both native path forms are valid.
  const lines: string[] =
    typeof patchArgs?.patch === "string" ? patchArgs.patch.replace(/\n$/, "").split("\n") : [];
  const hunk = lines.slice(3, -1);
  const patchValid =
    patchArgs &&
    Object.keys(patchArgs).every((key) => key === "patch" || key === "then") &&
    Object.keys(patchArgs).length === (hasThen ? 2 : 1) &&
    lines[0] === "*** Begin Patch" &&
    ["*** Update File: api/server.ts", "*** Update File: /workspace/api/server.ts"].includes(
      lines[1]!,
    ) &&
    lines[2] === "@@" &&
    lines.at(-1) === "*** End Patch" &&
    hunk.length > 0 &&
    hunk.every((line) => /^[ +-]/.test(line)) &&
    hunk
      .filter((line) => line[0] !== "+")
      .map((line) => line.slice(1) + "\n")
      .join("") === before &&
    hunk
      .filter((line) => line[0] !== "-")
      .map((line) => line.slice(1) + "\n")
      .join("") === expected;
  if (
    (patch.payload as any)?.name !== "apply_patch" ||
    !patchValid ||
    !patchOutput ||
    !patchApplied
  ) {
    throw new Error("fixture lacks successful apply_patch proof owned by its accepted model turn");
  }
  if (hasThen && !thenValid) {
    throw new Error("fixture apply_patch then command is not a successful verification read");
  }
  if (reads.length === 0 && !hasThen) {
    throw new Error("fixture lacks successful read-only verification after its patch");
  }
  const verified = reads.every((read) => {
    const args = argsOf(read);
    return (
      (read.payload as any)?.name === "exec_command" &&
      read.sequence > patchOutput.sequence &&
      readCommands.includes(args?.cmd) &&
      args.shell == null &&
      [undefined, null, "", "/workspace"].includes(args.workdir) &&
      Object.keys(args).every((key) =>
        ["cmd", "workdir", "shell", "login", "tty", "yield_time_ms", "max_output_tokens"].includes(
          key,
        ),
      ) &&
      verifiedRead((outputOf(read)?.payload as any)?.output)
    );
  });
  if (!verified) throw new Error("fixture lacks successful read-only verification after its patch");
}
