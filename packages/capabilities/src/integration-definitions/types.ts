export interface IntegrationDefinitionOAuth2Authentication {
  readonly kind: "oauth2";
  readonly provider: "google" | "microsoft";
  readonly authorizationUrl: string;
  readonly tokenUrl: string;
  readonly scopes: readonly string[];
  readonly tokenPlacement: {
    readonly carrier: "header";
    readonly name: "Authorization";
    readonly prefix: "Bearer ";
  };
}

export type IntegrationDefinitionSource =
  | Readonly<{
      kind: "google_discovery";
      url: string;
    }>
  | Readonly<{
      kind: "openapi";
      url: string;
      /**
       * The reviewed document actually read, when `url` names a moving
       * document (a branch head). `url` stays the installation identity; the
       * document is fetched from `pinned.url` and must match `pinned.sha256`,
       * so a provider's upstream change can't silently change the tools.
       */
      pinned?: Readonly<{ url: string; sha256: string }>;
      operationPathPrefixes?: readonly string[];
      /** Exact reviewed operations; never admit newly added provider methods implicitly. */
      operationAllowlist?: readonly Readonly<{
        path: string;
        method: "get" | "post" | "patch" | "put" | "delete";
        /**
         * A reviewed operation id, which names the tool. Lets one provider
         * operation back a second reviewed tool with its own request path.
         */
        operationId?: string;
        /** Reviewed short name that replaces the provider's summary. */
        summary?: string;
        /** Provider metadata often omits delegated scopes; bind the reviewed requirement. */
        requiredScopes?: readonly string[];
        /** Support the opaque continuation token without accepting arbitrary URLs. */
        odataSkipToken?: boolean;
        /**
         * A reviewed provider action that only reads (for example a POST search).
         * Only this reviewed list can relax the HTTP-method safety default.
         */
        readOnly?: true;
        /**
         * For a reviewed read-only Microsoft Search operation: the only entity
         * types a request may name. Other requests are rejected before any
         * credential is resolved, so other granted scopes stay behind their tools.
         */
        searchEntityTypes?: readonly string[];
        /** Reviewed guidance that replaces the provider's generic description. */
        description?: string;
        /**
         * The path actually sent when the provider's documented form fails.
         * The operation keeps its tool ID when the provider names it with an
         * operationId (otherwise the ID follows method and path). `{+name}`
         * expands a path parameter as a path: `/` is kept and each segment is
         * encoded once, an already percent-encoded segment as it is, for
         * example Graph's colon form `/sites/{site-id}:/{+path}`.
         * Path parameters follow the request path: one it doesn't name is
         * dropped, and one only it names is added as a required string.
         */
        requestPath?: string;
        /** Descriptions for path parameters only the request path names. */
        pathParameterDescriptions?: Readonly<Record<string, string>>;
        /** Query parameters the provider documents but rejects for this operation. */
        omitQueryParameters?: readonly string[];
      }>[];
      excludedOperationPathPrefixes?: readonly string[];
      /**
       * Opt-in generic access to the rest of the provider's API under these
       * path prefixes: a tool that finds operations in the reviewed document
       * and a read and a change tool that call one of them by path, for
       * operations the reviewed tools don't cover. The change tool always
       * needs approval by default.
       */
      genericPathScope?: Readonly<{
        prefixes: readonly string[];
        excludedPrefixes?: readonly string[];
      }>;
      /**
       * Reviewed summary and description for operations selected by prefix,
       * keyed `"<method> <path>"`, where the provider's text describes a
       * different operation.
       */
      operationText?: Readonly<
        Record<string, Readonly<{ summary?: string; description?: string }>>
      >;
      /** Expose JSON bodies without expanding the provider entity graph. */
      schemaMode?: "provider_validated_json";
    }>;

export interface IntegrationDefinition {
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  readonly protocol: "openapi";
  readonly provider: Readonly<{
    id: "google" | "microsoft";
    domain: string;
  }>;
  readonly source: IntegrationDefinitionSource;
  readonly baseUrl: string;
  readonly authentication: IntegrationDefinitionOAuth2Authentication;
  readonly healthCheck?: Readonly<{
    operationKey: string;
    arguments: Readonly<Record<string, unknown>>;
  }>;
  readonly facets: readonly IntegrationFacetDefinition[];
  /**
   * @deprecated Retained for source compatibility. Provider recommendations
   * never prevent an authorized user from choosing Allow, Ask, or Block.
   */
  readonly autoApproval?: Readonly<{
    forbiddenOperationKeys: readonly string[] | "all";
  }>;
}

export interface IntegrationFacetDefinition {
  readonly facetKey: string;
  readonly kind: "inbound_trigger" | "delivery_destination" | "identity_link";
  readonly configSchema: Readonly<Record<string, unknown>>;
  readonly capabilities: Readonly<Record<string, unknown>>;
}

export type ReviewedOperation = NonNullable<
  Extract<IntegrationDefinitionSource, { kind: "openapi" }>["operationAllowlist"]
>[number];
