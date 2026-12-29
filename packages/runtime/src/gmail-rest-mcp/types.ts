import type { McpServerConnectionRef, ToolAuthNeededPayload } from "@opengeni/contracts";
import type { NangoProxyTransport } from "@opengeni/contracts/nango";
import type { FetchLike } from "@opengeni/network";
import type { NangoUsageRecorder } from "../nango-transport";

export type ResolveCredentialResult =
  | {
      status: "ok";
      headers: Record<string, string>;
      connectionId: string;
      /** The provider's actual grants, when the connection broker knows them. */
      grantedScopes?: string[];
      authoritySource?: "host";
      authorizeProviderRequest?: () => Promise<boolean>;
      expiresAt?: Date | null;
      /** Present for a Nango-backed connection: send through the Nango proxy. */
      proxy?: NangoProxyTransport;
    }
  | {
      status: "auth_needed";
      reason: ToolAuthNeededPayload["reason"];
      providerDomain: string;
      authoritySource?: "host";
      provider?: string;
      connectionId?: string;
      scopes?: string[];
      resource?: string;
      selectedResources?: McpServerConnectionRef["selectedResources"];
      authorizationUrl?: string;
    };

export type GmailRestMcpServerOptions = {
  workspaceId: string;
  subjectId?: string;
  serverId: string;
  connectionRef: McpServerConnectionRef;
  resolveCredential: (input: {
    workspaceId: string;
    subjectId?: string;
    serverId: string;
    toolName?: string;
    connectionRef: McpServerConnectionRef;
    destinationUrl: string;
    forceRefresh?: boolean;
    acceptedTransports?: readonly "nango_proxy"[];
  }) => Promise<ResolveCredentialResult>;
  onAuthNeeded?: (payload: ToolAuthNeededPayload) => void | Promise<void>;
  onResolvedConnectionId?: (connectionId: string) => void;
  fetchImpl?: FetchLike;
  /** Best-effort accounting for requests sent through the Nango proxy. */
  recordNangoUsage?: NangoUsageRecorder;
  /** Private host callbacks; bytes and transfer URLs never enter model results. */
  materializeGmailFile?: (request: GmailFileMaterializationRequest) => Promise<unknown>;
  readGmailFile?: (request: {
    path: string;
    sha256: string;
    maxBytes: number;
  }) => Promise<Uint8Array>;
  watchTopicName?: string;
};

export type GmailFileMaterializationRequest = {
  serverId: string;
  connectionId: string;
  operationId: string;
  providerAttachmentId: { provider: "google-gmail"; kind: "attachment"; value: string };
  fileName: string;
  mediaType: string;
  bytes: Uint8Array;
  authorizeProviderRequest: () => Promise<boolean>;
};

export type GmailRestMcpBridgeConfig = {
  readonly url: string;
  readonly connectionRef?: McpServerConnectionRef;
};

export type GmailRestMcpBridgeContext = Omit<
  GmailRestMcpServerOptions,
  "serverId" | "connectionRef"
> & {
  readonly serverId: string;
};

export type GmailHeader = { name?: string; value?: string };

export type GmailPart = {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: GmailHeader[];
  body?: { attachmentId?: string; size?: number; data?: string };
  parts?: GmailPart[];
};

export type GmailMessage = {
  historyId?: string;
  raw?: string;
  id?: string;
  threadId?: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  sizeEstimate?: number;
  payload?: GmailPart;
};

export type GmailLabel = {
  id?: string;
  name?: string;
  type?: string;
  color?: { textColor?: string; backgroundColor?: string };
  threadsTotal?: number;
  threadsUnread?: number;
};
