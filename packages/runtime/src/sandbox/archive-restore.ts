import type { Settings } from "@opengeni/config";
import type {
  SandboxBackend,
  TarWorkspaceArchiveDescriptor,
  WorkspaceArchiveObjectRef,
} from "@opengeni/contracts";
import { type VerifiedWorkspaceArchive } from "./workspace-archive";
import { WorkspaceArchiveIntegrityError } from "./workspace-archive-integrity";

type ModalNativeWorkspacePersistence = "snapshot_filesystem" | "snapshot_directory";

export type RestoreWorkspaceArchive =
  | VerifiedWorkspaceArchive
  | {
      kind: "host_spool";
      descriptor: TarWorkspaceArchiveDescriptor;
      ref: WorkspaceArchiveObjectRef;
    };

function modalWorkspacePersistenceForRestore(
  archive: RestoreWorkspaceArchive | null,
): ModalNativeWorkspacePersistence | null {
  if (archive?.kind !== "provider_snapshot") return null;
  const snapshot = archive.nativeSnapshot;
  if (!snapshot) {
    throw new WorkspaceArchiveIntegrityError(
      "native_snapshot_reference_invalid",
      `selected native snapshot archive revision ${archive.descriptor.revision} has no decoded provider receipt`,
    );
  }
  const expected =
    snapshot.provider === "modal_snapshot_filesystem"
      ? "snapshot_filesystem"
      : snapshot.provider === "modal_snapshot_directory"
        ? "snapshot_directory"
        : null;
  if (!expected) return null;
  if (snapshot.workspacePersistence !== undefined && snapshot.workspacePersistence !== expected) {
    throw new WorkspaceArchiveIntegrityError(
      "native_snapshot_reference_invalid",
      `selected Modal snapshot archive revision ${archive.descriptor.revision} has inconsistent persistence metadata`,
    );
  }
  return expected;
}

export function settingsForWorkspaceArchiveRestore(
  backend: SandboxBackend,
  settings: Settings,
  archive: RestoreWorkspaceArchive | null,
): Settings {
  if (backend !== "modal") return settings;
  const workspacePersistence = modalWorkspacePersistenceForRestore(archive);
  if (workspacePersistence === "snapshot_filesystem" && archive?.kind === "provider_snapshot") {
    // Boot the selected filesystem image directly. SDK hydrateWorkspace would
    // create a second box and expose its identity only after old-box teardown.
    // The ordinary create callback must own the only destination before verify.
    return {
      ...settings,
      modalWorkspacePersistence: workspacePersistence,
      modalImageId: archive.nativeSnapshot!.snapshotId,
    };
  }
  if (
    workspacePersistence === "snapshot_directory" &&
    settings.modalWorkspacePersistence === "tar"
  ) {
    // An operator who configures tar keeps every save in their own object
    // storage. A directory snapshot only has to be mounted over the fresh
    // workspace, which the Modal session does whatever mode it saves in, so
    // the destination is created in tar mode and never writes another native
    // snapshot. A filesystem snapshot holds the whole machine, which a tar of
    // the workspace would not, so those sessions stay as they are.
    return settings;
  }
  return workspacePersistence && settings.modalWorkspacePersistence !== workspacePersistence
    ? { ...settings, modalWorkspacePersistence: workspacePersistence }
    : settings;
}
