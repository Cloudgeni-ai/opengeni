import {
  type ControlRequest,
  type ControlResponse,
  type FsEntry,
  FsEntryKind,
} from "@opengeni/agent-proto";
import { SelfhostedControlError } from "../control-rpc";
import { relativeConnectedMachinePath, resolveConnectedMachinePath } from "../workspace-path";

/**
 * The largest file written in one control message. The transport refuses a
 * message over 1 MiB, headers included; the rest is room for the path, the
 * request envelope and its signature. A larger file needs a transfer that does
 * not pass through the control connection.
 */
export const SELFHOSTED_PLACED_FILE_MAX_BYTES = 1000 * 1024;

/** A finished file put at its path on a machine, whole or not at all. */
export type PlaceFileRequest = {
  /** Absolute, or relative to the session's workspace root. */
  path: string;
  /** Read only once the machine is known to take it; the caller verifies it. */
  read: () => Promise<Uint8Array>;
  runAs?: string;
};

type Call = (
  op: NonNullable<ControlRequest["op"]>,
) => Promise<NonNullable<ControlResponse["result"]>>;

/**
 * Write one small file with the machine's own file operations, the same way on
 * every system: to a new name beside the target, then a rename over it. Safe to
 * repeat, since a target that already holds the content is left alone and an
 * unanswered write is made again under another name.
 */
export async function placeFile(
  request: PlaceFileRequest,
  machine: {
    workspaceRoot: string;
    call: Call;
    readFile: (path: string) => Promise<Uint8Array>;
  },
): Promise<void> {
  const { workspaceRoot, call } = machine;
  const runAs = request.runAs ?? "";
  const target = resolveConnectedMachinePath(workspaceRoot, request.path);
  const directory = target.slice(0, target.lastIndexOf("/"));
  const stat = async (path: string): Promise<FsEntry | undefined> => {
    const result = await call({ $case: "fsStat", fsStat: { path, runAs } });
    if (result.$case !== "fsStat") throw unexpected(result);
    return result.fsStat.exists ? result.fsStat.entry : undefined;
  };

  // The workspace may hold a link that leads out of it; never write through one.
  const parents: string[] = [];
  let parent = workspaceRoot.replace(/\/+$/u, "");
  for (const segment of (relativeConnectedMachinePath(workspaceRoot, directory) ?? "")
    .split("/")
    .filter(Boolean)) {
    parent = `${parent}/${segment}`;
    parents.push(parent);
  }
  const [existing, ...directories] = await Promise.all([target, ...parents].map(stat));
  const linked = directories.findIndex(
    (entry) => entry?.kind === FsEntryKind.FS_ENTRY_KIND_SYMLINK,
  );
  if (linked !== -1) {
    throw new Error(`Refusing symlinked attachment directory: ${parents[linked]}`);
  }
  if (existing && existing.kind !== FsEntryKind.FS_ENTRY_KIND_FILE) {
    throw new Error("Refusing non-file attachment target");
  }

  const content = await request.read();
  if (content.byteLength > SELFHOSTED_PLACED_FILE_MAX_BYTES) {
    throw new Error("The file is too large for one machine message");
  }
  const holdsContent = async (entry: FsEntry | undefined): Promise<boolean> =>
    entry?.kind === FsEntryKind.FS_ENTRY_KIND_FILE &&
    Number(entry.size) === content.byteLength &&
    Buffer.from(content).equals(await machine.readFile(target));
  if (await holdsContent(existing)) return;

  for (let attempt = 0; ; attempt++) {
    // Short on purpose: the target's own name may already be as long as the
    // file system allows.
    const staged = `${directory}/.opengeni-${crypto.randomUUID()}`;
    try {
      const written = await call({
        $case: "fsWrite",
        fsWrite: {
          path: staged,
          content,
          createParents: true,
          append: false,
          // As the download command leaves it: only for the owner, and read-only.
          mode: 0o400,
          runAs,
        },
      });
      if (written.$case !== "fsWrite") throw unexpected(written);
      if (Number(written.fsWrite.bytesWritten) !== content.byteLength) {
        throw new Error("The machine wrote only part of the file");
      }
      const moved = await call({
        $case: "fsMove",
        fsMove: { from: staged, to: target, overwrite: true, runAs },
      });
      if (moved.$case !== "fsMove") throw unexpected(moved);
      return;
    } catch (error) {
      await call({ $case: "fsRemove", fsRemove: { path: staged, recursive: false, runAs } }).catch(
        () => undefined,
      );
      const unanswered =
        error instanceof SelfhostedControlError && error.reason === "agent_reconnecting";
      if (!unanswered) throw error;
      // The rename may have happened even though its answer was lost.
      if (await holdsContent(await stat(target))) return;
      if (attempt > 0) throw error;
    }
  }
}

function unexpected(result: NonNullable<ControlResponse["result"]>): Error {
  return new Error(`selfhosted placeFile: unexpected result ${result.$case}`);
}
