import type { MCPServer } from "@openai/agents";
import type { AttemptToolDefinition } from "@opengeni/codemode";
import type { McpServerConnectionRef, ToolAuthNeededPayload } from "@opengeni/contracts";
import type { NangoProxyTransport } from "@opengeni/contracts/nango";

/**
 * The Agents SDK intentionally types only the fields it needs to project a
 * model function. Its MCP transport still returns the complete MCP Tool value.
 * Keep that complete descriptor here because the attempt catalog is also the
 * authoritative Codemode descriptor and must not discard output contracts or
 * presentation/effect metadata.
 */
export type RuntimeMcpTool = Awaited<ReturnType<MCPServer["listTools"]>>[number] &
  Pick<AttemptToolDefinition, "title" | "outputSchema" | "annotations" | "icons">;

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type ResolveConnectionCredentialInput = {
  workspaceId: string;
  subjectId?: string;
  serverId: string;
  toolName?: string;
  connectionRef: McpServerConnectionRef;
  /** Exact MCP destination whose request would receive the resolved headers. */
  destinationUrl: string;
  forceRefresh?: boolean;
  /** Internal credential lookup mode; preflight never refreshes or records usage. */
  credentialResolutionMode?: "execution" | "preflight";
  /** Approval preflight: an expired access token that has a refresh token passes. */
  preflightAcceptsRefreshableExpiry?: boolean;
  /** Frozen provider authority generation captured by the calling integration/catalog. */
  expectedAuthorityGeneration?: number;
  /** Transports the bridge can apply; a Nango connection resolves only with `nango_proxy`. */
  acceptedTransports?: readonly "nango_proxy"[];
};

export type ResolveConnectionCredentialResult =
  | {
      status: "ok";
      headers: Record<string, string>;
      connectionId: string;
      authoritySource?: "host";
      authorizeProviderRequest?: () => Promise<boolean>;
      /**
       * Record a destination refusal against the exact native credential used
       * for setup. A diagnostic only: the connection stays usable and retried.
       */
      reportMcpDestinationRefusal?: (reason: "blocked" | "unresolvable") => Promise<boolean>;
      /** Clear that saved diagnostic once setup reached the address. */
      clearMcpDestinationRefusal?: () => Promise<boolean>;
      /**
       * Record that the server answered setup with this HTTP error status
       * against the exact native credential used. A diagnostic only: the
       * connection stays usable and retried.
       */
      reportMcpSetupFailure?: (status: number) => Promise<boolean>;
      /** Clear that saved diagnostic once setup listed the server's tools. */
      clearMcpSetupFailure?: () => Promise<boolean>;
      /**
       * Record that the server refused this exact credential during setup. When
       * that confirms an earlier refusal, the connection stops being used until
       * it is reconnected.
       */
      reportMcpCredentialRefused?: (status: number) => Promise<boolean>;
      /** Metadata-only immutable authority binding supplied by the trusted worker resolver. */
      operationAuthorityDigest?: string;
      expiresAt?: Date | null;
      /** The provider's actual grants, when the connection broker knows them. */
      grantedScopes?: string[];
      /** Send the provider request through this Nango proxy (docs/nango.md). */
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
