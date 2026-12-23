import {
  BrowserSessionMutationResponse,
  PublishBrowserRevisionResponse,
} from "@opengeni/contracts";
import { add } from "../add-tool";
import type { InteractionToolContext } from "../context";
import { withSessionHint } from "../missing-sessions";
import {
  BrowserIdentityInput,
  BrowserIdentityOutput,
  BrowserLifecycleInput,
  BrowserPublishInput,
} from "../schemas/browser-sessions";

/** Saved identities, publishing and the life of a browser. */
export function addBrowserSessionTools(tools: InteractionToolContext): void {
  add(tools, {
    name: "browser_identity",
    codemodePath: ["interaction", "browser", "identity"],
    title: "Manage reusable browser identities",
    description:
      "List, inspect, create, update, or list immutable revisions of reusable BrowserIdentities. Update can rename, archive/restore, or select the default revision for browsers opened later; it never changes a live browser. Live browser state changes only through explicit browser_publish.",
    input: BrowserIdentityInput,
    output: BrowserIdentityOutput,
    readOnly: false,
    idempotent: true,
    execute: async (value, context) => {
      if (value.operation === "list") {
        return {
          operation: value.operation,
          result: await tools.input.transport.listBrowserIdentities(tools.input.workspaceId, {
            includeArchived: value.includeArchived ?? false,
          }),
        };
      }
      if (value.operation === "get") {
        return {
          operation: value.operation,
          result: await tools.input.transport.getBrowserIdentity(
            tools.input.workspaceId,
            value.identityId,
          ),
        };
      }
      if (value.operation === "revisions") {
        return {
          operation: value.operation,
          result: await tools.input.transport.listBrowserRevisions(
            tools.input.workspaceId,
            value.identityId,
          ),
        };
      }
      if (value.operation === "update") {
        return {
          operation: value.operation,
          result: await tools.input.transport.updateBrowserIdentity(
            tools.input.workspaceId,
            value.identityId,
            {
              operationId: context.operationId,
              expectedVersion: value.expectedVersion,
              ...(value.name !== undefined ? { name: value.name } : {}),
              ...(value.status !== undefined ? { status: value.status } : {}),
              ...(value.defaultRevisionId !== undefined
                ? { defaultRevisionId: value.defaultRevisionId }
                : {}),
            },
          ),
        };
      }
      return {
        operation: value.operation,
        result: await tools.input.transport.createBrowserIdentity(tools.input.workspaceId, {
          operationId: context.operationId,
          name: value.name,
        }),
      };
    },
  });

  add(tools, {
    name: "browser_publish",
    codemodePath: ["interaction", "browser", "publish"],
    title: "Save browser identity version",
    description:
      "Explicitly quiesce and save the live BrowserSession as an immutable child revision of a reusable BrowserIdentity. Nothing is written back automatically. After you log in with workspace or task credentials, publish so later browsers reuse the signed-in session instead of logging in again; do not publish after logging in with an Only me secret, because browser identities are shared with the whole workspace.",
    input: BrowserPublishInput,
    output: PublishBrowserRevisionResponse,
    readOnly: false,
    idempotent: true,
    execute: async (value, context) =>
      await withSessionHint(
        tools,
        "BrowserSession",
        value.browserSessionId,
        "required",
        async () =>
          await tools.input.transport.publishBrowserRevision(
            tools.input.workspaceId,
            value.browserSessionId,
            {
              operationId: context.operationId,
              identityId: value.identityId,
              expectedHeadGeneration: value.expectedHeadGeneration,
              ...(value.advanceDefault !== undefined
                ? { advanceDefault: value.advanceDefault }
                : {}),
            },
          ),
      ),
  });

  add(tools, {
    name: "browser_lifecycle",
    codemodePath: ["interaction", "browser", "lifecycle"],
    title: "Change browser lifecycle",
    description:
      "Suspend, resume, or end one BrowserSession through its durable exactly-once lifecycle journal. End a disposable managed session you created when its task is finished and no continuation or human handoff needs it; this releases the browser process and removes its private profile. Suspend instead when supported if later work needs the private working checkpoint; suspension does not publish a reusable identity version. Do not end another actor's, shared, or attached user browser merely because your turn is finished or it appears idle.",
    input: BrowserLifecycleInput,
    output: BrowserSessionMutationResponse,
    readOnly: false,
    idempotent: true,
    execute: async (value, context) =>
      await withSessionHint(
        tools,
        "BrowserSession",
        value.browserSessionId,
        "required",
        async () => {
          const request = { operationId: context.operationId };
          if (value.action === "suspend") {
            return await tools.input.transport.suspendBrowserSession(
              tools.input.workspaceId,
              value.browserSessionId,
              request,
            );
          }
          if (value.action === "resume") {
            return await tools.input.transport.resumeBrowserSession(
              tools.input.workspaceId,
              value.browserSessionId,
              request,
            );
          }
          tools.currentTab.forgetSession(value.browserSessionId);
          return await tools.input.transport.endBrowserSession(
            tools.input.workspaceId,
            value.browserSessionId,
            request,
          );
        },
      ),
  });
}
