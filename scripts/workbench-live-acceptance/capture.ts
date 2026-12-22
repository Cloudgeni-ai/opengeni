import { isRecord } from "@opengeni/contracts/values";
import type {
  GetWorkspaceCaptureResponse,
  OpenGeniClient,
  SessionEvent,
  WorkspaceCaptureManifest,
} from "@opengeni/sdk";
import { sha256 } from "./args";
import { waitForSessionEvent, waitForSettled } from "./events";
import { progress } from "./receipt";

const initialCaptureRecoveryPolicyV1 =
  "typed-repository-read-unavailable-single-read-only-retry-v1";

export async function waitForCapture(
  client: OpenGeniClient,
  workspaceId: string,
  sessionId: string,
  timeoutMs: number,
): Promise<Extract<GetWorkspaceCaptureResponse, { available: true }>> {
  const deadline = Date.now() + timeoutMs;
  let repositoryReadRecoveryAttempted = false;
  while (Date.now() < deadline) {
    const capture = await client.getWorkspaceCapture(workspaceId, sessionId);
    if (capture.available) return capture;
    if (capture.degradedReason) {
      if (
        capture.degradedReason !== "repository_read_unavailable" ||
        repositoryReadRecoveryAttempted
      ) {
        throw new Error(
          `capture degraded: ${capture.degradedReason} under ${initialCaptureRecoveryPolicyV1}`,
        );
      }
      repositoryReadRecoveryAttempted = true;
      const retryMarker = `OPENGENI_CAPTURE_RETRY_${sessionId.replaceAll("-", "_").toUpperCase()}`;
      const afterSequence = (await client.getSession(workspaceId, sessionId)).lastSequence;
      const queue = await client.getQueue(workspaceId, sessionId);
      await client.sendMessage(workspaceId, sessionId, {
        text: [
          "Run exactly one terminal command and do nothing else.",
          "The command is read-only and retries a typed transient workspace-capture repository read.",
          "```bash",
          `test -d api/.git && test -d web/.git && test -d nested/deep/repo/.git && git -C api status --porcelain >/dev/null && git -C web status --porcelain >/dev/null && git -C web-linked status --porcelain >/dev/null && git -C nested/deep/repo status --porcelain >/dev/null && printf '${retryMarker}\n'`,
          "```",
          "After the command succeeds, stop.",
        ].join("\n"),
        controlEtag: queue.effectiveControl.controlEtag,
        clientEventId: `workbench-capture-retry:${crypto.randomUUID()}`,
      });
      const remainingForMarker = deadline - Date.now();
      if (remainingForMarker <= 0) break;
      await waitForSessionEvent(
        client,
        workspaceId,
        sessionId,
        afterSequence,
        remainingForMarker,
        (event) =>
          event.type === "agent.toolCall.output" &&
          JSON.stringify(event.payload ?? {}).includes(retryMarker),
        "the typed repository-read capture recovery marker",
      );
      const remainingForSettlement = deadline - Date.now();
      if (remainingForSettlement <= 0) break;
      const settled = await waitForSettled(client, workspaceId, sessionId, remainingForSettlement);
      if (settled.status !== "idle") {
        throw new Error(
          `capture recovery turn ended in ${settled.status} under ${initialCaptureRecoveryPolicyV1}`,
        );
      }
      continue;
    }
    await Bun.sleep(1_000);
  }
  throw new Error("capture did not become available before timeout");
}

export function assertFixtureToolOutput(events: readonly SessionEvent[], marker: string): void {
  const observed = events.some(
    (event) =>
      event.type === "agent.toolCall.output" &&
      JSON.stringify(event.payload ?? {}).includes(marker),
  );
  if (!observed) {
    throw new Error("acceptance fixture command did not emit its exact marker");
  }
}

export async function loadManifest(
  response: Extract<GetWorkspaceCaptureResponse, { available: true }>,
): Promise<WorkspaceCaptureManifest> {
  let value: unknown = response.manifest;
  if (!value && response.manifestUrl) {
    const fetched = await fetch(response.manifestUrl.url, {
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(30_000),
    });
    if (!fetched.ok) throw new Error(`capture manifest download returned ${fetched.status}`);
    value = await fetched.json();
  }
  if (!isRecord(value)) throw new Error("capture response has no manifest object");
  const manifest = value as unknown as WorkspaceCaptureManifest;
  if (
    manifest.version !== 1 ||
    manifest.revision !== response.revision ||
    manifest.capturedAt !== response.capturedAt ||
    manifest.turnId !== response.turnId ||
    manifest.leaseEpoch !== response.leaseEpoch ||
    manifest.repos.length !== response.stats.repoCount ||
    manifest.files.length !== response.stats.fileCount
  ) {
    throw new Error("capture manifest identity or counts do not match response metadata");
  }
  return manifest;
}

export function assertFixtureCapture(manifest: WorkspaceCaptureManifest, marker: string): void {
  const roots = new Set(manifest.repos.map((repo) => repo.root));
  for (const root of ["api", "web", "web-linked", "nested/deep/repo"])
    if (!roots.has(root)) throw new Error(`capture is missing repo ${root}`);
  const files = new Map(manifest.files.map((file) => [file.path, file]));
  for (const path of [
    "api/server.ts",
    "api/notes.txt",
    "api/empty.txt",
    "api/binary.dat",
    "api/signed-preview.txt",
    "api/too-large.bin",
    "api/run.sh",
    "api/server-link.ts",
    "api/über λ.txt",
    "web/app.js",
    "web/renamed.txt",
    "web/deleted.txt",
    "web-linked/worktree-marker.txt",
    "nested/deep/repo/deep.txt",
  ]) {
    if (!files.has(path)) throw new Error(`capture is missing fixture file ${path}`);
  }
  if (files.has("api/external-link")) {
    throw new Error("escaping symlink content was captured instead of being confined");
  }
  if (files.has("api/external-dir")) {
    throw new Error("escaping directory symlink content was captured instead of being confined");
  }
  if (!files.get("api/binary.dat")?.isBinary) throw new Error("binary fixture was not classified");
  if (!files.get("api/too-large.bin")?.tooLarge)
    throw new Error("too-large fixture was not guarded");
  if (!files.get("web/deleted.txt")?.deleted) throw new Error("deleted fixture was not retained");
  if (files.get("api/empty.txt")?.sizeBytes !== 0) throw new Error("empty fixture size drifted");
  const expectedContent = new Map<string, Uint8Array>([
    [
      "api/server.ts",
      Buffer.from(`export const marker = "${marker}";\nexport const status = 204;\n`),
    ],
    ["api/notes.txt", Buffer.from(`untracked ${marker}\n`)],
    ["api/empty.txt", Buffer.alloc(0)],
    ["api/binary.dat", Buffer.from([0, 1, 254, 255])],
    ["api/signed-preview.txt", Buffer.alloc(307_200, "s")],
    ["api/run.sh", Buffer.from(`#!/bin/sh\necho ${marker}\n`)],
    [
      "api/server-link.ts",
      Buffer.from(`export const marker = "${marker}";\nexport const status = 204;\n`),
    ],
    ["api/über λ.txt", Buffer.from(`unicode ${marker}\n`)],
    ["web/app.js", Buffer.from(`console.log("staged and unstaged ${marker}");\n`)],
    ["web/renamed.txt", Buffer.from("rename me\n")],
    ["web-linked/worktree-marker.txt", Buffer.from(`linked ${marker}\n`)],
    ["nested/deep/repo/deep.txt", Buffer.from(`deep ${marker}\n`)],
  ]);
  for (const [path, content] of expectedContent) {
    const file = files.get(path);
    if (file?.sizeBytes !== content.byteLength || file.hash !== sha256(content)) {
      throw new Error(`capture content identity drifted for ${path}`);
    }
  }
  const tooLarge = files.get("api/too-large.bin");
  if (tooLarge?.hash !== null || tooLarge.contentRef !== null) {
    throw new Error("too-large fixture retained content identity or storage reference");
  }
  const deleted = files.get("web/deleted.txt");
  if (deleted?.hash !== null || deleted.contentRef !== null || deleted.sizeBytes !== 0) {
    throw new Error("deleted fixture retained after-image content");
  }

  const repo = (root: string) => manifest.repos.find((candidate) => candidate.root === root);
  const status = (root: string, path: string) =>
    repo(root)?.status.find((candidate) => candidate.path === path);
  if (status("api", "server.ts")?.worktree !== "modified") {
    throw new Error("unstaged fixture status drifted");
  }
  if (status("api", "notes.txt")?.worktree !== "untracked") {
    throw new Error("untracked fixture status drifted");
  }
  const stagedAndUnstaged = status("web", "app.js");
  if (stagedAndUnstaged?.index !== "modified" || stagedAndUnstaged.worktree !== "modified") {
    throw new Error("staged-plus-unstaged fixture status drifted");
  }
  const renamed = status("web", "renamed.txt");
  if (renamed?.index !== "renamed" || renamed.oldPath !== "old-name.txt") {
    throw new Error("renamed fixture status drifted");
  }
  if (status("web", "deleted.txt")?.index !== "deleted") {
    throw new Error("deleted fixture status drifted");
  }
  if (
    manifest.repos.some((candidate) =>
      candidate.status.some(
        (item) => item.path.startsWith("node_modules/") || item.path.startsWith("dist/"),
      ),
    )
  ) {
    throw new Error("ignored dependency or build residue leaked into repository status");
  }

  const apiDiff = manifest.repos.find((candidate) => candidate.root === "api")?.diff ?? [];
  const server = apiDiff.find((file) => file.path === "server.ts");
  if (!server?.hunks.some((hunk) => hunk.lines.some((line) => line.text.includes(marker)))) {
    throw new Error("capture diff does not contain the deterministic marker");
  }
  for (const [path, target] of [
    ["external-link", `/tmp/opengeni-${marker}`],
    ["external-dir", `/tmp/opengeni-dir-${marker}`],
  ] as const) {
    const link = apiDiff.find((file) => file.path === path);
    const diffText = link?.hunks.flatMap((hunk) => hunk.lines).map((line) => line.text);
    if (
      link?.status !== "untracked" ||
      !diffText?.includes(target) ||
      diffText.some((line) => line.includes("outside secret"))
    ) {
      throw new Error(`escaping symlink diff lost link-only semantics for ${path}`);
    }
  }

  const treeNode = (path: string) => {
    const visit = (node: WorkspaceCaptureManifest["treeIndex"]): typeof node | undefined => {
      if (node.path === path) return node;
      for (const child of node.children ?? []) {
        const found = visit(child);
        if (found) return found;
      }
      return undefined;
    };
    return visit(manifest.treeIndex);
  };
  for (const path of ["api/server-link.ts", "api/external-link", "api/external-dir"]) {
    if (treeNode(path)?.type !== "symlink")
      throw new Error(`tree lost symlink metadata for ${path}`);
  }
  if (((treeNode("api/run.sh")?.mode ?? 0) & 0o111) === 0) {
    throw new Error("tree lost executable mode metadata");
  }
  if (!treeNode("api/über λ.txt")) throw new Error("tree lost Unicode path metadata");
  if (manifest.stats.binaryCount < 1 || manifest.stats.tooLargeCount < 1) {
    throw new Error("capture statistics lost binary or too-large accounting");
  }
}

export async function verifySignedFileExpiry(
  client: OpenGeniClient,
  workspaceId: string,
  sessionId: string,
  manifest: WorkspaceCaptureManifest,
): Promise<void> {
  const file = manifest.files.find((candidate) => candidate.path === "api/signed-preview.txt");
  if (!file?.hash) throw new Error("signed-size capture fixture has no integrity hash");
  const first = await client.getWorkspaceCaptureFile(
    workspaceId,
    sessionId,
    file.path,
    manifest.revision,
  );
  if (!first.contentUrl || first.content !== null) {
    throw new Error("signed-size fixture did not use a signed content URL");
  }
  const expiresAt = Date.parse(first.contentUrl.expiresAt);
  if (!Number.isFinite(expiresAt)) throw new Error("signed URL expiry is invalid");
  const waitMs = Math.max(0, expiresAt - Date.now() + 2_000);
  progress(`waiting ${Math.ceil(waitMs / 1_000)}s to prove signed URL expiry`);
  await Bun.sleep(waitMs);
  const expired = await fetch(first.contentUrl.url, {
    credentials: "omit",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(30_000),
  }).catch(() => null);
  if (expired?.ok) throw new Error("expired capture URL remained usable");

  const refreshed = await client.getWorkspaceCaptureFile(
    workspaceId,
    sessionId,
    file.path,
    manifest.revision,
  );
  if (!refreshed.contentUrl) throw new Error("capture API did not mint a refreshed signed URL");
  const response = await fetch(refreshed.contentUrl.url, {
    credentials: "omit",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`refreshed capture URL returned ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (sha256(bytes) !== file.hash)
    throw new Error("refreshed capture bytes failed integrity check");
}
