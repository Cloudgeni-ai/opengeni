import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import type { ChatClient } from "@opengeni/sdk";
import { CheckIcon, CopyIcon, KeyRoundIcon, Loader2Icon, SparklesIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { apiBaseUrl } from "@/api";
import { Button } from "@opengeni/react/ui/button";
import { useCopyToClipboard } from "@opengeni/react/ui/copy-field";
import { Disclosure } from "@opengeni/react/ui/disclosure";
import { ErrorMessage } from "@opengeni/react/ui/error-message";
import { LogoTile } from "@opengeni/react/ui/logo-tile";
import { Skeleton } from "@opengeni/react/ui/skeleton";
import {
  apiErrorDetails,
  userErrorText,
  userErrorTextWithoutReference,
} from "@opengeni/react/ui/api-error";
import { onboardingJourney } from "@/lib/onboarding-analytics";
import {
  DEVELOPER_SETUP_INITIAL_MESSAGE,
  DEVELOPER_SETUP_KEY_ITEM_NAME,
  DEVELOPER_SETUP_WORKSPACE_NAME,
  CODING_AGENT_KEY_VARIABLE,
  codingAgentSetupPrompt,
  deploymentApiOrigin,
  developerSetupKeyRequest,
  developerSetupModelContext,
} from "@opengeni/react/app/lib/onboarding-use-case";
import { clearPendingDeveloperSetup } from "@/lib/pending-developer-setup";

/**
 * Where onboarding sends the person when it finishes somewhere other than
 * home: a chat, a ready-made agent's guided setup (`agentSetup`, its
 * template key), or a workspace's new-chat page when there is neither.
 */
export type OnboardingDestination = {
  workspaceId: string;
  sessionId?: string;
  agentSetup?: string;
};

type DeveloperSetupClient = Pick<
  ChatClient<OpenGeniBrowserClient>,
  | "createOrganizationApiKey"
  | "listOrganizationApiKeys"
  | "deleteOrganizationApiKey"
  | "createWorkspace"
  | "vaults"
  | "getNewSessionDraft"
  | "saveNewSessionDraft"
>;

/**
 * Saves the signup key in the person's Only-me vault in the setup workspace,
 * so the setup chat (and workers it starts) use it through a reference.
 */
async function saveSetupKey(
  client: DeveloperSetupClient,
  workspaceId: string,
  token: string,
): Promise<void> {
  const vaults = client.vaults(workspaceId);
  const existing = await vaults.listVaults();
  const vault =
    existing.find((each) => each.ownerKind === "user" && each.isDefault && each.canWrite) ??
    existing.find((each) => each.ownerKind === "user" && each.canWrite) ??
    // "Private" is the Only-me default vault's name; the server adopts it as the default.
    (await vaults.createVault({ name: "Private", ownerKind: "user" }));
  await vaults.createItem(vault.id, {
    type: "api_key",
    name: DEVELOPER_SETUP_KEY_ITEM_NAME,
    fields: [{ name: "value", value: token }],
  });
}

type KeyState =
  | { status: "creating" }
  | { status: "ready"; token: string; prefix: string }
  /** A live setup key from an earlier visit (a reload): its token can't be shown again. */
  | { status: "existing"; prefix: string; ids: string[] }
  | { status: "failed"; error: unknown };

type KeyOutcome =
  | { created: { token: string; apiKey: { prefix: string } } }
  | { existing: { prefix: string; ids: string[] } };

/**
 * Live keys this step created earlier. A failed listing returns none, so the
 * step still creates a key (the pre-reload behavior) rather than blocking.
 */
async function liveSetupKeys(
  client: DeveloperSetupClient,
  organizationId: string,
): Promise<{ id: string; prefix: string }[]> {
  try {
    const name = developerSetupKeyRequest().name;
    const now = Date.now();
    return (await client.listOrganizationApiKeys(organizationId)).filter(
      (key) =>
        key.name === name && !key.revokedAt && (!key.expiresAt || Date.parse(key.expiresAt) > now),
    );
  } catch {
    return [];
  }
}

/**
 * "Add AI agents to my product", after the organization and model steps. The
 * signed-in owner's click on that path is what creates the organization's
 * full-access setup key, once, and shows it only here. From there the
 * person either lets Opengeni implement the integration in a new "Opengeni
 * setup" workspace (its new-chat page opens with the setup chat ready to
 * send, so it works before any model is connected), or uses their own coding agent: copy the key into the
 * product's server-only env, then copy a prompt that names that variable.
 *
 * The key never enters a chat: it is saved in the person's Only-me vault, the
 * setup chat's instructions name only its {{secret:...}} reference, and the
 * coding-agent prompt carries the variable name, never the key.
 */
export function DeveloperSetupStep({
  client,
  organizationId,
  organizationName,
  onComplete,
}: {
  client?: DeveloperSetupClient | undefined;
  organizationId: string;
  organizationName?: string | undefined;
  onComplete: (destination?: OnboardingDestination) => void;
}) {
  const [key, setKey] = useState<KeyState>({ status: "creating" });
  const [attempt, setAttempt] = useState(0);
  const [opening, setOpening] = useState(false);
  const [promptCopied, setPromptCopied] = useState(false);
  // One key per attempt, even when React runs the effect twice.
  const keyRequests = useRef(new Map<number, Promise<KeyOutcome>>());
  // Earlier setup keys to revoke before the next attempt creates a new one.
  const replaceKeyIds = useRef<string[]>([]);
  // What "Let Opengeni implement it" already created, so a retry resumes.
  const implementProgress = useRef<{ workspaceId?: string; keySaved?: boolean }>({});
  const promptCopy = useCopyToClipboard();
  const keyCopy = useCopyToClipboard();
  const facts = {
    apiBaseUrl: deploymentApiOrigin(apiBaseUrl, window.location),
    organizationId,
    organizationName,
  };

  useEffect(() => {
    onboardingJourney().viewed("developer_setup");
  }, []);

  useEffect(() => {
    if (!client) {
      setKey({ status: "failed", error: new Error("Sign in again to create your API key.") });
      return;
    }
    let active = true;
    setKey({ status: "creating" });
    let request = keyRequests.current.get(attempt);
    if (!request) {
      const replacing = replaceKeyIds.current;
      replaceKeyIds.current = [];
      request = (async (): Promise<KeyOutcome> => {
        if (replacing.length > 0) {
          await Promise.all(
            replacing.map((id) => client.deleteOrganizationApiKey(organizationId, id)),
          );
        } else {
          // A reload must not mint another full-access key.
          const live = await liveSetupKeys(client, organizationId);
          if (live.length > 0) {
            return {
              existing: { prefix: live[0]!.prefix, ids: live.map((item) => item.id) },
            };
          }
        }
        return {
          created: await client.createOrganizationApiKey(
            organizationId,
            developerSetupKeyRequest(),
          ),
        };
      })();
      keyRequests.current.set(attempt, request);
    }
    request.then(
      (outcome) => {
        if (!active) return;
        if ("existing" in outcome) setKey({ status: "existing", ...outcome.existing });
        else
          setKey({
            status: "ready",
            token: outcome.created.token,
            prefix: outcome.created.apiKey.prefix,
          });
      },
      (error: unknown) => {
        if (active) setKey({ status: "failed", error });
      },
    );
    return () => {
      active = false;
    };
  }, [attempt, client, organizationId]);

  const finish = useCallback(
    (via: "copied_prompt" | "skipped") => {
      if (opening) return;
      onboardingJourney().completed("developer_setup", via);
      clearPendingDeveloperSetup();
      onComplete();
    },
    [onComplete, opening],
  );

  async function implementWithOpengeni(): Promise<void> {
    if (!client || opening) return;
    setOpening(true);
    const token = key.status === "ready" ? key.token : null;
    const progress = implementProgress.current;
    try {
      progress.workspaceId ??= (
        await client.createWorkspace({
          accountId: organizationId,
          name: DEVELOPER_SETUP_WORKSPACE_NAME,
        })
      ).id;
      const workspaceId = progress.workspaceId;
      if (token && progress.keySaved === undefined) {
        // Without it the chat still works; its instructions say no key is saved.
        progress.keySaved = await saveSetupKey(client, workspaceId, token).then(
          () => true,
          () => false,
        );
      }
      const keySaved = progress.keySaved ?? false;
      // The setup chat waits in that workspace's composer, ready to send. It
      // starts on whatever model the person has, and with none yet the
      // composer offers to connect one, so this works before any model or
      // credits exist.
      const draft = await client.getNewSessionDraft(workspaceId);
      await client.saveNewSessionDraft(workspaceId, {
        text: DEVELOPER_SETUP_INITIAL_MESSAGE,
        resources: draft.resources,
        tools: draft.tools,
        toolsProvided: draft.toolsProvided,
        model: draft.model,
        reasoningEffort: draft.reasoningEffort,
        latencyMode: draft.latencyMode,
        ...(draft.modelProvided !== undefined ? { modelProvided: draft.modelProvided } : {}),
        options: {
          ...draft.options,
          agent: {
            ...draft.options.agent,
            instructions: developerSetupModelContext({
              ...facts,
              keySaved,
            }),
          },
        },
        expectedRevision: draft.revision,
      });
      onboardingJourney().completed("developer_setup", "implement_with_opengeni");
      clearPendingDeveloperSetup();
      onComplete({ workspaceId });
    } catch (error) {
      toast.error("Couldn't open your setup chat", { description: userErrorText(error) });
      setOpening(false);
    }
  }

  async function copyKey(): Promise<void> {
    if (key.status !== "ready") return;
    if (!(await keyCopy.copy(key.token))) {
      toast.error("Couldn't copy the key", {
        description: "Select the key above and copy it by hand.",
      });
    }
  }

  async function copyPrompt(): Promise<void> {
    if (await promptCopy.copy(codingAgentSetupPrompt(facts))) {
      setPromptCopied(true);
    } else {
      toast.error("Couldn't copy the prompt", {
        description: "Expand “Preview the prompt” below and copy it from there.",
      });
    }
  }

  const ready = key.status === "ready";
  return (
    <section className="og-page-glow flex min-h-0 flex-1 overflow-y-auto px-4 py-8">
      <div className="m-auto w-full max-w-lg rounded-xl border border-border bg-surface p-6 shadow-sm sm:p-8">
        <LogoTile icon={<KeyRoundIcon />} tone="brand" />
        <h1 className="mt-4 text-xl font-semibold tracking-tight">Add AI agents to your product</h1>
        <p className="mt-2 text-sm leading-relaxed text-fg-muted">
          {ready
            ? "Your API key is ready. Choose who builds the integration."
            : key.status === "existing"
              ? "Choose who builds the integration."
              : "Getting your API key ready. Then choose who builds the integration."}
        </p>

        {key.status === "creating" ? (
          <div role="status" className="mt-6">
            <Skeleton className="h-10 w-full rounded-[10px]" />
            <span className="sr-only">Creating your API key</span>
          </div>
        ) : key.status === "existing" ? (
          <div className="mt-6 grid gap-2 rounded-[10px] border border-border bg-surface-2 p-3">
            <p className="text-sm text-fg">
              You already created a setup key (
              <code translate="no" className="font-mono">
                {key.prefix}…
              </code>
              ). It's shown only once, so it can't be shown again.
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="justify-self-start"
              disabled={!client || opening}
              onClick={() => {
                replaceKeyIds.current = key.ids;
                setAttempt((value) => value + 1);
              }}
            >
              Replace it with a new key
            </Button>
            <p className="text-xs leading-[18px] text-fg-muted">
              The old key stops working. Keep it if you already saved it.
            </p>
          </div>
        ) : key.status === "failed" ? (
          <div className="mt-6">
            <ErrorMessage
              variant="block"
              title="Couldn't create your API key."
              announce
              action={
                client ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setAttempt((value) => value + 1)}
                  >
                    Try again
                  </Button>
                ) : undefined
              }
              {...apiErrorDetails(key.error)}
            >
              {userErrorTextWithoutReference(key.error)}
            </ErrorMessage>
          </div>
        ) : null}

        <div className="mt-6 grid gap-2">
          <Button
            type="button"
            size="lg"
            className="w-full"
            disabled={!client || opening || key.status === "creating"}
            onClick={() => void implementWithOpengeni()}
          >
            {opening ? (
              <Loader2Icon className="size-4 animate-spin" />
            ) : (
              <SparklesIcon className="size-4" />
            )}
            {opening ? "Opening your setup chat…" : "Let Opengeni implement it"}
          </Button>
          <p className="text-xs leading-[18px] text-fg-muted">
            {key.status === "existing"
              ? `Opens a new ${DEVELOPER_SETUP_WORKSPACE_NAME} workspace with your setup message ready to send. It can't reuse a key that was already shown, so replace the key above first if the agent should test with it.`
              : `Opens a new ${DEVELOPER_SETUP_WORKSPACE_NAME} workspace that already has your key, with your setup message ready to send. Send it and the agent asks about your product, suggests connecting GitHub, and builds it with you.`}
          </p>
        </div>

        {ready ? (
          <div className="mt-6 grid gap-4 border-t border-border pt-6">
            <div>
              <h2 className="text-sm font-medium text-fg">Or use your own coding agent</h2>
              <p className="mt-1 text-xs leading-[18px] text-fg-muted">
                Claude Code, Codex, Cursor or ChatGPT, in your product's repository.
              </p>
            </div>
            <ol className="m-0 grid list-none gap-4 p-0">
              <li className="grid gap-2">
                <h3 className="text-sm font-medium text-fg">1. Copy your key</h3>
                <code
                  translate="no"
                  data-slot="developer-setup-key"
                  className="block rounded-[10px] border border-border bg-surface-2 px-3 py-2.5 font-mono text-xs leading-[18px] break-all text-fg select-all"
                >
                  {key.token}
                </code>
                <Button
                  type="button"
                  variant="outline"
                  size="lg"
                  className="w-full"
                  disabled={opening}
                  onClick={() => void copyKey()}
                >
                  {keyCopy.state === "copied" ? (
                    <CheckIcon className="size-4" />
                  ) : (
                    <CopyIcon className="size-4" />
                  )}
                  {keyCopy.state === "copied" ? "Key copied" : "Copy key"}
                </Button>
                <p className="text-xs leading-[18px] text-fg-muted">
                  Add it to your product's server-only .env as{" "}
                  <code translate="no" className="font-mono text-fg">
                    {CODING_AGENT_KEY_VARIABLE}
                  </code>
                  . Shown only here. It has full access and expires in 30 days.
                </p>
              </li>
              <li className="grid gap-2">
                <h3 className="text-sm font-medium text-fg">2. Copy the prompt</h3>
                <Button
                  type="button"
                  variant="outline"
                  size="lg"
                  className="w-full"
                  disabled={opening}
                  onClick={() => void copyPrompt()}
                >
                  {promptCopy.state === "copied" ? (
                    <CheckIcon className="size-4" />
                  ) : (
                    <CopyIcon className="size-4" />
                  )}
                  {promptCopy.state === "copied" ? "Prompt copied" : "Copy prompt"}
                </Button>
                <p className="text-xs leading-[18px] text-fg-muted" role="status">
                  {promptCopied
                    ? "Paste it into your coding agent. It reads the key from your .env, never from the chat."
                    : `It doesn't include your key. It tells the agent to read ${CODING_AGENT_KEY_VARIABLE} from your server's .env and how to get the Opengeni plugin.`}
                </p>
                <Disclosure title="Preview the prompt">
                  <pre
                    tabIndex={0}
                    className="max-h-64 max-w-full overflow-auto overscroll-contain rounded-[10px] border border-border bg-surface-2 p-3 text-xs leading-[18px] whitespace-pre-wrap text-fg"
                  >
                    <code translate="no" className="font-mono">
                      {codingAgentSetupPrompt(facts)}
                    </code>
                  </pre>
                </Disclosure>
              </li>
            </ol>
          </div>
        ) : null}

        <Button
          type="button"
          variant="ghost"
          className="mt-5 w-full text-fg-muted"
          disabled={opening}
          onClick={() => finish(promptCopied ? "copied_prompt" : "skipped")}
        >
          {promptCopied ? "Go to Opengeni" : "Skip for now"}
        </Button>
      </div>
    </section>
  );
}
