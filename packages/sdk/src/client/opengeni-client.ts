import { OpenGeniInteractionClient } from "../interaction";
import type { OpenGeniToolTransport, OpenGeniToolsFacade, OpenGeniWorkspaceTools } from "../tools";
import type {
  ChatSession,
  ChatSessionLineageResponse,
  ChatSessionListResponse,
  Session,
  SessionLineageResponse,
  SessionListResponse,
  SessionResponseMode,
} from "../types";
import type { OpenGeniClientOptions } from "./options";
import { WorkspacesApi } from "./workspaces";

/**
 * Typed client for the Opengeni public API. Framework-agnostic: only needs
 * WHATWG `fetch` + streams, so it runs in Node 18+, Bun, Deno, browsers, and
 * edge runtimes.
 */
function createLazyToolsFacade(transport: OpenGeniToolTransport): OpenGeniToolsFacade {
  return {
    forWorkspace(workspaceId: string): OpenGeniWorkspaceTools {
      const normalizedWorkspaceId = workspaceId.trim();
      if (!normalizedWorkspaceId) throw new TypeError("workspaceId is required");
      let workspaceTools: Promise<OpenGeniWorkspaceTools> | undefined;
      const load = (): Promise<OpenGeniWorkspaceTools> =>
        (workspaceTools ??= import("../tools").then(({ OpenGeniToolsClient }) =>
          new OpenGeniToolsClient(transport).forWorkspace(normalizedWorkspaceId),
        ));
      const node = (path: readonly string[]): OpenGeniWorkspaceTools =>
        new Proxy(
          (async (...args: unknown[]) => {
            let target: unknown = await load();
            for (const segment of path) {
              target = (target as Record<string, unknown>)[segment];
            }
            if (typeof target !== "function") throw new TypeError("Tool path is not callable");
            return await Reflect.apply(target, undefined, args);
          }) as unknown as OpenGeniWorkspaceTools,
          {
            get: (_target, property) => {
              if (property === "then") return undefined;
              if (typeof property !== "string") return undefined;
              return node([...path, property]);
            },
          },
        );
      return new Proxy(Object.create(null) as OpenGeniWorkspaceTools, {
        get: (_target, property) => {
          if (property === "$targetProtocol")
            return transport.toolGatewayMode === "catalog" ? undefined : 1;
          if (property === "then") return undefined;
          if (typeof property !== "string") return undefined;
          return node([property]);
        },
      });
    },
  };
}

type ChatSessionMethods =
  | "createSession"
  | "getSession"
  | "updateSession"
  | "updateSessionToolPolicy"
  | "updateSessionAgent"
  | "updateSessionSkills"
  | "removeSessionResources"
  | "listSessions"
  | "listSessionPage"
  | "updateSessionPin"
  | "updateSessionAttention"
  | "updateSessionArchive"
  | "updateSessionRetention"
  | "updateSessionUnattended"
  | "getSessionLineage"
  | "updateSessionChannel";

type ClientCloneMethods = "withHeaders" | "asUser" | "asService";

type ChatResult<Result> =
  Result extends Promise<infer Value>
    ? Promise<
        Value extends Session
          ? Omit<Value, "instructions" | "skills" | "effectiveTools"> &
              Partial<Pick<Value, "instructions" | "skills" | "effectiveTools">>
          : Value extends Session[]
            ? ChatSession[]
            : Value extends SessionListResponse
              ? ChatSessionListResponse
              : Value extends SessionLineageResponse
                ? ChatSessionLineageResponse
                : Value
      >
    : Result extends OpenGeniClient
      ? ChatClient<Result>
      : Result;

/** Explicit compact session methods; every other SDK method keeps its existing signature. */
export type ChatClient<Client extends OpenGeniClient = OpenGeniClient> = Omit<
  Client,
  ChatSessionMethods | ClientCloneMethods
> & {
  [
    Method in Extract<keyof Client, ChatSessionMethods | ClientCloneMethods>
  ]: Client[Method] extends (...args: infer Args) => infer Result
    ? (...args: Args) => ChatResult<Result>
    : never;
};

/**
 * The complete client. Each API area is a class in its own file here; the areas
 * extend one another in alphabetical order, so this class has every method.
 */
export class OpenGeniClient extends WorkspacesApi {
  private readonly responseClients = new Map<SessionResponseMode, this>();
  get toolGatewayMode(): "target" | "catalog" {
    return this.options.toolGatewayMode ?? "target";
  }
  /** Resource-oriented Browser/Computer facade over this exact authenticated client. */
  readonly interaction: OpenGeniInteractionClient;
  /** Dynamic typed tool facade backed by the canonical workspace gateway. */
  readonly tools: OpenGeniToolsFacade;

  constructor(options: OpenGeniClientOptions) {
    super(options);
    this.interaction = new OpenGeniInteractionClient(this);
    this.tools = createLazyToolsFacade(this);
  }

  /** Opt another client into compact session reads without changing existing readers. */
  withSessionResponse(mode: "chat"): ChatClient<this>;
  withSessionResponse(mode: "full"): this;
  withSessionResponse(mode: SessionResponseMode): this | ChatClient<this> {
    if (this.sessionResponse === mode) return this;
    const existing = this.responseClients.get(mode);
    if (existing) return existing;
    const client = this.withHeaders({});
    client.sessionResponse = mode;
    this.responseClients.set(mode, client);
    return client;
  }
}
