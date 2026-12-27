import {
  APP_ACTION_CALL_TOOL_NAME,
  appActionCallNeedsConfirmation,
  appActionCallHandlesSecrets,
  appActionBefore,
  appActionConfirmationTitle,
  appActionTargetFacts,
  type AppActionTargets,
} from "@opengeni/contracts/app-actions";
import {
  appActionCallShowsSecret,
  appActionNewChatWorkspace,
  type OtherWorkspaceToolCall,
  otherWorkspaceToolCall,
  otherWorkspaceToolNamedArguments,
  otherWorkspaceToolTarget,
  otherWorkspaceToolTitle,
  reachesOtherWorkspaces,
  settledWorkspaceAccess,
  type WorkspaceAccessCheck,
  workspaceAccessCallDecision,
} from "@opengeni/contracts/app-action-workspace-access";
import type { Settings } from "@opengeni/config";
import type { ToolReviewAfter, ToolReviewBefore } from "@opengeni/contracts";
import {
  prefixedMcpToolName,
  type ConnectorActionPolicyHooks,
  type ConnectorActionToolCall,
} from "@opengeni/runtime";
import { videoPolicyCardPrice } from "../video-generation-availability";

/** As whom this turn's app actions run; see resolveSessionAppActionAuthority. */
export type AppActionAuthorityKind =
  | "full_access"
  | "workspace_access"
  | "confirm"
  | "read_only"
  | "unavailable";

/** The live check's answer: how changes run, and for whom when a person asks. */
export type AppActionAuthority = {
  kind: AppActionAuthorityKind;
  /** The person the chat acts for, when there is one. */
  subjectId?: string;
  /** With full access in this workspace: whether they can confirm what it doesn't cover. */
  canConfirm?: boolean;
};

/** The person a card's targets are read as; what they may see is read live. */
export type AppActionReader = { subjectId: string };

const APP_ACTION_CALL_MODEL_NAME = prefixedMcpToolName("opengeni", APP_ACTION_CALL_TOOL_NAME);

/** The chat asking, and the deployment settings that price what it asks. */
type AppActionChat = { workspaceId: string; sessionId: string; settings?: Settings };

/** The approval id a paired read's permission check uses: `<approvalId>:current-values`. */
const CURRENT_VALUES_CHECK_SUFFIX = ":current-values";

/** What one confirmation card shows: its question and the facts under it. */
export type AppActionApprovalCard = {
  title: string;
  targetFacts: Array<{ label: string; value: string }>;
  /** An update's current values, so its review shows what changes. */
  before?: ToolReviewBefore | undefined;
  /** What the computed fields read as after it (see ToolReviewContext.after). */
  after?: ToolReviewAfter | undefined;
  /** Arguments the title already names (see ToolReviewContext.detailsOnly). */
  detailsOnly?: string[] | undefined;
  /** Full access in the chat's workspace would have let the change run. */
  coveredByWorkspaceAccess?: true | undefined;
};

/**
 * The card's question, plus the price when the change starts something paid
 * (turning on video paid with Opengeni credits), so one yes covers the cost.
 */
function confirmationTitle(args: unknown, chat: AppActionChat, targets?: AppActionTargets): string {
  const title = appActionConfirmationTitle(args, chat, targets);
  const price = chat.settings ? videoPolicyCardPrice(chat.settings, args) : null;
  return titleWithinLimit(price ? `${title} ${price}` : title);
}

function titleWithinLimit(full: string): string {
  // The saved review's title holds at most 256 characters. Cut by code
  // point, so half an emoji never reaches the saved review's JSON.
  if (full.length <= TITLE_LIMIT) return full;
  let cut = "";
  for (const point of full) {
    if (cut.length + point.length > TITLE_LIMIT - 1) break;
    cut += point;
  }
  return `${cut.trimEnd()}…`;
}

const TITLE_LIMIT = 256;

/**
 * Word an app action's pending approval as the same plain question its saved
 * review asks, so every surface that draws the approval from the event alone
 * (embeds, the session-ui components, the chat's history) shows it too:
 * `cards` holds what this attempt's reviews saved, by call id, and its facts
 * ride along so history can tell two alike apart; a call without one is
 * worded from its checked arguments. Presentation only.
 */
export function withAppActionApprovalTitle(
  approval: unknown,
  chat: AppActionChat & { cards?: ReadonlyMap<string, AppActionApprovalCard> },
): unknown {
  if (!approval || typeof approval !== "object" || Array.isArray(approval)) return approval;
  const item = approval as Record<string, unknown>;
  const raw =
    item.rawItem && typeof item.rawItem === "object" && !Array.isArray(item.rawItem)
      ? (item.rawItem as Record<string, unknown>)
      : {};
  const callId = raw.callId ?? item.callId ?? item.id;
  const saved = typeof callId === "string" ? chat.cards?.get(callId) : undefined;
  const appAction = (item.name ?? item.toolName ?? raw.name) === APP_ACTION_CALL_MODEL_NAME;
  // Another of Opengeni's tools asks here only with a card of its own.
  if (!appAction && !saved) return approval;
  const display =
    item.display && typeof item.display === "object" && !Array.isArray(item.display)
      ? (item.display as Record<string, unknown>)
      : {};
  return {
    ...item,
    display: {
      ...display,
      ...(appAction ? { toolName: APP_ACTION_CALL_TOOL_NAME } : {}),
      title: saved?.title ?? confirmationTitle(item.arguments ?? raw.arguments, chat),
    },
    // Beside the display, which older clients parse strictly.
    ...(saved && saved.targetFacts.length > 0 ? { targetFacts: saved.targetFacts } : {}),
    // The chat can offer full access in the workspace instead of asking again.
    // The API decides who may give it.
    ...(saved?.coveredByWorkspaceAccess ? { coveredByWorkspaceAccess: true } : {}),
  };
}

/**
 * Decide, per admin_action_call, whether it waits for the person's
 * confirmation in the chat: a change in a session without full access does,
 * with a plain question as the card's title that names what it changes, as
 * `targets` reads it from Opengeni's own records (never the call's text),
 * and the facts that tell it apart. A read, a full-access session,
 * and anything the API refuses whatever the answer (an action that doesn't
 * exist, one that handles secrets, a change from a read-only embed, a turn
 * where the route is unavailable) run without a card, so nobody is asked to
 * allow what can't run. The API checks the confirmation again before a change
 * runs.
 *
 * A chat with full access in its own workspace asks only for what that doesn't
 * cover (`workspaceAccessDecision`, which the API applies again): a call that
 * reaches further, reads in another workspace included, gives access or handles
 * a secret. Where nobody can answer no card is shown, and the API refuses.
 *
 * There Opengeni's own session tools ask too when they name another workspace
 * (`asksForSomeCalls`): each other call of theirs is left unmanaged, so it runs
 * as in any chat, without a saved request. Every other call passes through
 * untouched.
 *
 * One call keeps its first decision and wording within an attempt, so its
 * preparation, execution and pending event always agree; `cards` receives
 * each card by call id for the pending event.
 */
export function withAppActionConfirmation(
  policy: ConnectorActionPolicyHooks,
  chat: AppActionChat & {
    authority: () => Promise<AppActionAuthority>;
    /** Whether a person can answer in this chat; read only with full access in the workspace. */
    interactive?: () => Promise<boolean>;
    /** Whether chats this person starts in a workspace get full access in it. */
    newChatsGetAccess?: (whose: { workspaceId: string; subjectId: string }) => Promise<boolean>;
    /** Whether what the call depends on is as full access here needs, read as that person. */
    holds?: (check: WorkspaceAccessCheck, reader: AppActionReader) => Promise<boolean>;
    /** What the call's ids name, read as the person the chat acts for. */
    targets?: (args: unknown, reader: AppActionReader) => Promise<AppActionTargets>;
    /**
     * The card a previous attempt saved for this call, so a resumed attempt
     * asks with the same words instead of reading its targets again.
     */
    saved?: (approvalId: string, toolName: string) => Promise<AppActionApprovalCard | undefined>;
    cards?: Map<string, AppActionApprovalCard>;
  },
): ConnectorActionPolicyHooks {
  // In flight too, so parallel hooks for one call share one decision.
  const decided = new Map<string, Promise<AppActionApprovalCard | null>>();
  // What a card was worded from, so the current values the runtime reads
  // before the person is asked (a paired read) can join it.
  const wordedFrom = new Map<
    string,
    {
      targets: AppActionTargets | undefined;
      subjectId: string | undefined;
      asksForSecrets: boolean;
    }
  >();
  const decide = async (call: ConnectorActionToolCall): Promise<ConnectorActionToolCall> => {
    if (call.serverId !== "opengeni") return call;
    const elsewhere = otherWorkspaceToolCall(call.toolName, call.arguments, chat.workspaceId);
    if (call.toolName !== APP_ACTION_CALL_TOOL_NAME && !elsewhere) return call;
    let pending = decided.get(call.approvalId);
    if (!pending) {
      pending = (async () => {
        const everyChange =
          !elsewhere &&
          appActionCallNeedsConfirmation(call.arguments) &&
          !appActionCallHandlesSecrets(call.arguments);
        // Current values read for another card never ask on their own.
        const inWorkspace = elsewhere
          ? null
          : workspaceAccessCallDecision(call.arguments, chat.workspaceId);
        const beyondWorkspace =
          !call.approvalId.endsWith(CURRENT_VALUES_CHECK_SUFFIX) &&
          (elsewhere !== null || inWorkspace?.runs === false);
        if (!everyChange && !beyondWorkspace) return null;
        const authority = await chat.authority();
        const { subjectId } = authority;
        // What it reaches may be there already; unknown asks. Asked about every
        // change, the card says whether access here would have let this one run.
        const covered =
          (authority.kind === "workspace_access" ||
            (authority.kind === "confirm" && everyChange)) &&
          !elsewhere &&
          inWorkspace !== null &&
          subjectId !== undefined &&
          (
            await settledWorkspaceAccess(
              inWorkspace,
              async (check) => (await chat.holds?.(check, { subjectId })) ?? false,
            )
          ).runs;
        if (authority.kind === "workspace_access" && covered) return null;
        const asks =
          authority.kind === "confirm"
            ? everyChange
            : authority.kind === "workspace_access" &&
              beyondWorkspace &&
              authority.canConfirm === true &&
              // Unknown reads as someone there: the card waits, it never runs.
              ((await chat.interactive?.().catch(() => true)) ?? true);
        if (!asks) return null;
        const worded =
          (await chat.saved?.(call.approvalId, call.toolName).catch(() => undefined)) ??
          (elsewhere
            ? await elsewhereCard(elsewhere, authority)
            : await cardFor(call.approvalId, call.arguments, authority));
        const card: AppActionApprovalCard = covered
          ? { ...worded, coveredByWorkspaceAccess: true }
          : worded;
        chat.cards?.set(call.approvalId, card);
        return card;
      })();
      decided.set(call.approvalId, pending);
      // A failed decision is decided again next time.
      pending.catch(() => decided.delete(call.approvalId));
      // A paired read's own check is asked once and never again: not kept.
      if (call.approvalId.endsWith(CURRENT_VALUES_CHECK_SUFFIX))
        void pending.finally(() => decided.delete(call.approvalId)).catch(() => undefined);
    }
    let card = await pending;
    if (card) {
      // The card's own facts and values only: none when it has none.
      const {
        targetFacts: _earlier,
        before: read,
        after: readAfter,
        detailsOnly: _named,
        ...context
      } = call.reviewContext ?? {};
      // Values the runtime read with the action's paired read, for a card
      // the server's records didn't fill: they join it once, as read.
      const from = wordedFrom.get(call.approvalId);
      if (!card.before && read && from) {
        card = withPairedRead(call.arguments, card, from, read, readAfter);
        wordedFrom.delete(call.approvalId);
        decided.set(call.approvalId, Promise.resolve(card));
        chat.cards?.set(call.approvalId, card);
      }
      return {
        ...call,
        approvalMode: "session_mcp",
        defaultDecision: "ask",
        reviewContext: {
          kind: "generic",
          ...context,
          title: card.title,
          ...(card.targetFacts.length > 0 ? { targetFacts: card.targetFacts } : {}),
          ...(card.before ? { before: card.before } : {}),
          ...(card.before && card.after ? { after: card.after } : {}),
          ...(card.detailsOnly?.length ? { detailsOnly: card.detailsOnly } : {}),
        },
      };
    }
    // No card: nothing the runtime read joins the call unmarked.
    const { approvalMode: _approvalMode, reviewContext, ...rest } = call;
    const { before: _before, after: _after, ...plain } = reviewContext ?? {};
    return {
      ...rest,
      ...(reviewContext ? { reviewContext: { kind: "generic", ...plain } } : {}),
      defaultDecision: "allow",
    };
  };
  /** A new chat that starts with full access in its workspace says so before it is allowed. */
  const newChatFacts = async (args: unknown, subjectId: string | undefined) => {
    const workspaceId = subjectId ? appActionNewChatWorkspace(args, chat.workspaceId) : null;
    if (!workspaceId || !subjectId || !chat.newChatsGetAccess) return [];
    const gets = await chat.newChatsGetAccess({ workspaceId, subjectId }).catch(() => false);
    return gets
      ? [{ label: "Access", value: "The new chat gets full access in its workspace." }]
      : [];
  };
  const secretFacts = (args: unknown, asksForSecrets: boolean) =>
    asksForSecrets && appActionCallShowsSecret(args)
      ? [{ label: "Secret", value: "It will be visible in this chat." }]
      : [];
  const withPairedRead = (
    args: unknown,
    card: AppActionApprovalCard,
    from: {
      targets: AppActionTargets | undefined;
      subjectId: string | undefined;
      asksForSecrets: boolean;
    },
    read: ToolReviewBefore,
    after: ToolReviewAfter | undefined,
  ): AppActionApprovalCard => {
    // Read as the person the chat acts for, maybe of their own data (a
    // draft): only they see it again, nobody by their own access.
    const { subjectId: _claimed, source: _source, ...values } = read;
    const before: ToolReviewBefore = {
      ...values,
      ...(from.subjectId ? { subjectId: from.subjectId } : {}),
      source: "paired_read",
    };
    const facts = appActionTargetFacts(args, chat, from.targets, {
      before,
      ...(after ? { after } : {}),
    });
    return {
      ...card,
      targetFacts: [...secretFacts(args, from.asksForSecrets), ...facts].slice(0, 12),
      before,
      ...(after ? { after } : {}),
    };
  };
  /** A session tool's call on another workspace, named as that workspace and chat are. */
  const elsewhereCard = async (
    call: OtherWorkspaceToolCall,
    authority: AppActionAuthority,
  ): Promise<AppActionApprovalCard> => {
    const targets =
      chat.targets && authority.subjectId && call.workspaceId !== "all"
        ? await chat
            .targets(otherWorkspaceToolTarget(call), { subjectId: authority.subjectId })
            .catch(() => undefined)
        : undefined;
    const question = otherWorkspaceToolTitle(call, targets);
    const title = titleWithinLimit(question);
    return {
      title,
      targetFacts: [],
      // A name the title had to cut isn't one the person can read.
      ...(title === question
        ? { detailsOnly: otherWorkspaceToolNamedArguments(call, targets) }
        : {}),
    };
  };
  const cardFor = async (
    approvalId: string,
    args: unknown,
    authority: AppActionAuthority,
  ): Promise<AppActionApprovalCard> => {
    // Targets are read only as the person asked; a lookup that fails keeps
    // the plain wording, and the card still asks.
    const targets =
      chat.targets && authority.subjectId
        ? await chat.targets(args, { subjectId: authority.subjectId }).catch(() => undefined)
        : undefined;
    const read = appActionBefore(args, chat, targets);
    // Only full access in the workspace asks for a call that shows a secret.
    const asksForSecrets = authority.kind === "workspace_access";
    if (!read)
      wordedFrom.set(approvalId, { targets, subjectId: authority.subjectId, asksForSecrets });
    // Who it was read as sees it again without another read; anyone else
    // only while they can see the record.
    const before = read && authority.subjectId ? { ...read, subjectId: authority.subjectId } : read;
    return {
      title: confirmationTitle(args, chat, targets),
      targetFacts: [
        ...secretFacts(args, asksForSecrets),
        ...(await newChatFacts(args, authority.subjectId)),
        ...appActionTargetFacts(args, chat, targets),
      ].slice(0, 12),
      ...(before ? { before } : {}),
    };
  };
  /**
   * A session tool's call that asks nobody has nothing to save. One an earlier
   * attempt asked about still settles its request, whatever the access is now.
   */
  const unmanaged = async (call: ConnectorActionToolCall, decision: ConnectorActionToolCall) =>
    call.serverId === "opengeni" &&
    reachesOtherWorkspaces(call.toolName) &&
    decision.defaultDecision !== "ask" &&
    (otherWorkspaceToolCall(call.toolName, call.arguments, chat.workspaceId) === null ||
      !chat.saved ||
      (await chat.saved(call.approvalId, call.toolName).then(
        (card) => card === undefined,
        () => false,
      )));
  const preparing =
    (prepare: ConnectorActionPolicyHooks["prepare"]) => async (call: ConnectorActionToolCall) => {
      const decision = await decide(call);
      return (await unmanaged(call, decision))
        ? ({ managed: false, decision: "unmanaged" } as const)
        : await prepare(decision);
    };
  return {
    // In every chat, since access can be given in the middle of a turn.
    asksForSomeCalls: (serverId, toolName) =>
      serverId === "opengeni" && reachesOtherWorkspaces(toolName),
    ...(policy.preview ? { preview: preparing(policy.preview) } : {}),
    prepare: preparing(policy.prepare),
    ...(policy.approvedEdits ? { approvedEdits: policy.approvedEdits } : {}),
    begin: async (call) => {
      const decision = await decide(call);
      return (await unmanaged(call, decision))
        ? { allowed: true, managed: false }
        : await policy.begin(decision);
    },
    complete: policy.complete,
  };
}
