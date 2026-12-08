import { t } from "@opengeni/react/app/lib/console-text";
import { ArtifactSessionPage } from "@opengeni/react/app/components/session/artifact-session-page";
import { editableArtifactKernelRuntime as documentRuntime } from "@opengeni/artifact-kernel-wasm-document";
import { editableArtifactKernelRuntime as presentationRuntime } from "@opengeni/artifact-kernel-wasm-presentation";
import { editableArtifactKernelRuntime as spreadsheetRuntime } from "@opengeni/artifact-kernel-wasm-spreadsheet";
import {
  EditableArtifactView,
  artifactLoadErrorView,
  type ArtifactLoadErrorView,
  type OpenedEditableArtifact,
} from "@opengeni/react/artifacts";
import type { AccessContext, Workspace } from "@opengeni/sdk";
// Vite turns this public SDK Worker entry into a deployment-owned module URL.
// oxlint-disable-next-line import/default
import artifactWorkerUrl from "@opengeni/sdk/editable-artifacts/worker?worker&url";

import { apiBaseUrl, authHeadersForAccessKey, getStoredAccessKey } from "@/api";
import { useAppContext } from "@opengeni/react/app/app-context";
import {
  ARTIFACT_ACCESS_REQUIRED,
  isArtifactReadDenied,
} from "@opengeni/react/app/lib/artifact-access";
import {
  createConsoleEditableArtifactReplicaId,
  createConsoleEditableArtifactAuthority,
  resolveConsoleEditableArtifactWorkerUrl,
} from "@/lib/editable-artifact-browser";
import { editableArtifactClient } from "@/lib/editable-artifact-client";
import { downloadEditableArtifact } from "@/lib/editable-artifact-download";

const absoluteApiBaseUrl = new URL(apiBaseUrl || "/", window.location.origin);

/** First-party consumer of the exact public SDK/React editable-artifact API. */
export function EditableArtifactRoute({
  fromSession,
  embedded = false,
  ...params
}: Readonly<{
  workspaceId: string;
  artifactId: string;
  fromSession?: string | undefined;
  embedded?: boolean;
  /** `slides`: the phone app's viewer, a presentation looked through slide by slide. */
  presentationDisplay?: "editor" | "slides" | undefined;
}>) {
  if (embedded) return <EditableArtifactContent {...params} embedded />;
  return (
    <ArtifactSessionPage
      workspaceId={params.workspaceId}
      artifactId={params.artifactId}
      fromSession={fromSession}
      showAllArtifacts
      // Documents, spreadsheets and presentations share one address.
      linkKind="document"
    >
      <EditableArtifactContent {...params} />
    </ArtifactSessionPage>
  );
}

function EditableArtifactContent({
  workspaceId,
  artifactId,
  embedded = false,
  presentationDisplay,
}: Readonly<{
  workspaceId: string;
  artifactId: string;
  embedded?: boolean;
  presentationDisplay?: "editor" | "slides" | undefined;
}>) {
  const context = useAppContext();
  const insecureLoopback =
    absoluteApiBaseUrl.protocol === "http:" && isLoopbackHost(absoluteApiBaseUrl.hostname);
  const headers = authHeadersForAccessKey(getStoredAccessKey());
  const workspace = context.workspaces.find((candidate) => candidate.id === workspaceId);
  return (
    <div data-workspace-scroll-owner="self-managed" className="h-full min-h-0">
      <EditableArtifactView
        baseUrl={absoluteApiBaseUrl}
        workspaceId={workspaceId}
        artifactId={artifactId}
        authorityKey={JSON.stringify([
          context.accessKeyVersion,
          workspace?.accountId ?? null,
          context.accessContext,
        ])}
        showHeader={!embedded}
        presentationDisplay={presentationDisplay}
        // No Download on a deployment that reports it cannot export: the
        // request would only pin a version and then be refused.
        exportArtifact={
          context.clientConfig.artifactExport === false
            ? undefined
            : (opened, format, signal) =>
                downloadEditableArtifact(
                  editableArtifactClient,
                  workspaceId,
                  opened,
                  format,
                  signal,
                )
        }
        describeError={(error): ArtifactLoadErrorView =>
          isArtifactReadDenied(error, context.accessContext, workspaceId)
            ? {
                title: "You can't open this artifact",
                message: ARTIFACT_ACCESS_REQUIRED,
                retryable: false,
              }
            : artifactLoadErrorView(t, error, "editable")
        }
        open={() =>
          loadArtifact({
            workspaceId,
            artifactId,
            accessKeyVersion: context.accessKeyVersion,
            accessContext: context.accessContext,
            workspace,
          })
        }
        runtimes={{
          document: documentRuntime,
          spreadsheet: spreadsheetRuntime,
          presentation: presentationRuntime,
          workerUrl: resolveConsoleEditableArtifactWorkerUrl(
            artifactWorkerUrl,
            window.location.origin,
          ),
          applicationOrigin: window.location.origin,
          ...(insecureLoopback ? { allowInsecureDevelopmentAssets: true } : {}),
        }}
        transport={{
          credentials: "include",
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
          ...(insecureLoopback ? { allowInsecureDevelopmentTransport: true } : {}),
        }}
      />
    </div>
  );
}

async function loadArtifact(
  input: Readonly<{
    workspaceId: string;
    artifactId: string;
    accessKeyVersion: number;
    accessContext: AccessContext;
    workspace: Workspace | undefined;
  }>,
): Promise<OpenedEditableArtifact> {
  const authority = await createConsoleEditableArtifactAuthority({
    deploymentOrigin: absoluteApiBaseUrl.origin,
    workspace: input.workspace,
    accessContext: input.accessContext,
    accessKeyVersion: input.accessKeyVersion,
  });
  const replicaId = createConsoleEditableArtifactReplicaId();
  const artifact = await editableArtifactClient.getEditableArtifact(
    input.workspaceId,
    input.artifactId,
    { replicaId },
  );
  return Object.freeze({ artifact, authority, replicaId });
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}
