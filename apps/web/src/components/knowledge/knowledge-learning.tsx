import { DEFAULT_AGENT_LEARNING } from "@opengeni/contracts";
import type {
  AgentLearningCategory,
  AgentLearningMode,
  AgentLearningSettingsRecord,
} from "@opengeni/sdk";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { Button } from "@opengeni/react/ui/button";
import { InlineHelp } from "@opengeni/react/ui/inline-help";
import { Notice } from "@opengeni/react/ui/notice";
import { SegmentedControl } from "@opengeni/react/ui/segmented-control";
import { Section, SectionStack } from "@opengeni/react/ui/section";
import {
  SettingNavRow,
  SettingRow,
  SettingRowGroup,
  SettingRowSkeleton,
} from "@opengeni/react/ui/setting-row";
import { useAppContext } from "@opengeni/react/app/app-context";
import {
  AGENT_LEARNING_TITLE,
  IDENTITY_POLICY_MODE,
  IDENTITY_POLICY_VALUE,
  LEARNING_MODE_LABEL,
} from "@opengeni/react/app/lib/agent-learning-vocabulary";
import { isPermissionDenied } from "@opengeni/react/ui/api-error";
import type { CompanyProfileAgentPolicy } from "@opengeni/react/app/types";

import { errorText } from "./knowledge-data";

/* ----------------------------------------------------------------------------
   Agent learning: what agents may change on their own, and what waits for
   your OK. One control, "Automatic | Review first | Off", worded the same
   everywhere. Shared chats and your private chats are two labelled groups;
   organization owners and admins also get the organization identity here, in the same
   words. Each change saves at once, so the page has no footer. It is a
   workspace settings page (Settings > Agent learning); Knowledge's ⋯ menu,
   Review and the chat Agent tab link to it.
   -------------------------------------------------------------------------- */

export { AGENT_LEARNING_TITLE };

export const LEARNING_DESTINATIONS: AgentLearningCategory[] = [
  "knowledge",
  "instructions",
  "skills",
];

export const LEARNING_DESTINATION_LABEL: Record<AgentLearningCategory, string> = {
  knowledge: "Knowledge",
  instructions: "Instructions",
  skills: "Skills",
};

const CONSEQUENCE: Record<AgentLearningCategory, Record<AgentLearningMode, string>> = {
  knowledge: {
    automatic: "Agents add facts and decisions to the Library right away.",
    review_first: "Agents propose facts and decisions. They wait in Review for your OK.",
    off: "Agents can't add knowledge. They still read what's in the Library.",
  },
  instructions: {
    automatic: "Agents can add small rules to the instructions.",
    review_first: "Agents propose rule changes. They wait in Review for your OK.",
    off: "Agents can't change the instructions. People still can.",
  },
  skills: {
    automatic: "Agents can save step-by-step procedures as skills.",
    review_first: "Agents propose new skills. They wait in Review for your OK.",
    off: "Agents can't create or change skills. They still use the ones you have.",
  },
};

const IDENTITY_CONSEQUENCE: Record<AgentLearningMode, string> = {
  automatic:
    "Agents apply identity and mission changes an owner or admin asks for in a chat right away.",
  review_first:
    "Agents draft identity and mission changes an owner or admin asks for, and that person confirms them in the chat.",
  off: "Agents can't change the organization identity. Owners and admins still can.",
};

const MODES: AgentLearningMode[] = ["automatic", "review_first", "off"];

export interface IdentityLearningPolicy {
  mode: AgentLearningMode | null;
  loading: boolean;
  error: unknown;
  reload: () => void;
  save: (mode: AgentLearningMode) => Promise<void>;
}

/**
 * Whether agents may change the organization identity (owners and admins). Reads
 * nothing when `enabled` is false and returns null, so callers render no row.
 */
export function useIdentityLearningPolicy(
  workspaceId: string,
  enabled: boolean,
): IdentityLearningPolicy | null {
  const { client } = useAppContext();
  const [policy, setPolicy] = useState<CompanyProfileAgentPolicy | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [retry, setRetry] = useState(0);
  const latest = useRef<CompanyProfileAgentPolicy | null>(null);
  latest.current = policy;
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    setPolicy(null);
    setError(null);
    void client
      .getCompanyProfileAgentPolicy(workspaceId)
      .then((value) => {
        if (current) setPolicy(value);
      })
      .catch((reason: unknown) => {
        if (current) setError(reason);
      });
    return () => {
      current = false;
    };
  }, [client, workspaceId, enabled, retry]);
  const save = useCallback(
    async (mode: AgentLearningMode) => {
      const base = latest.current;
      if (!base) return;
      const next = await client.updateCompanyProfileAgentPolicy(workspaceId, {
        mode: IDENTITY_POLICY_VALUE[mode],
        expectedVersion: base.version,
        operationId: crypto.randomUUID(),
      });
      setPolicy(next);
    },
    [client, workspaceId],
  );
  const reload = useCallback(() => setRetry((value) => value + 1), []);
  if (!enabled) return null;
  return {
    mode: policy ? IDENTITY_POLICY_MODE[policy.mode] : null,
    loading: policy === null && error === null,
    error,
    reload,
    save,
  };
}

export type LearningScope = "workspace" | "personal";

export interface LearningDefaults {
  record: AgentLearningSettingsRecord | null;
  modes: Record<AgentLearningCategory, AgentLearningMode>;
  loading: boolean;
  error: string | null;
  reload: () => void;
  save: (category: AgentLearningCategory, mode: AgentLearningMode) => Promise<void>;
}

/** The defaults for shared chats (workspace) or your private chats (personal). */
export function useLearningDefaults(workspaceId: string, scope: LearningScope): LearningDefaults {
  const context = useAppContext();
  const [record, setRecord] = useState<AgentLearningSettingsRecord | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const latest = useRef<AgentLearningSettingsRecord | null>(null);
  latest.current = record;
  useEffect(() => {
    let current = true;
    setRecord(null);
    setError(null);
    void context.client
      .getAgentLearningSettings(workspaceId, scope)
      .then((value) => {
        if (current) setRecord(value);
      })
      .catch((reason: unknown) => {
        if (current) setError(errorText(reason));
      });
    return () => {
      current = false;
    };
  }, [context.client, workspaceId, scope, retry]);

  const save = useCallback(
    async (category: AgentLearningCategory, mode: AgentLearningMode) => {
      const base = latest.current;
      if (!base) return;
      const invocation = context.captureWorkspaceInvocation(workspaceId);
      if (!invocation) return;
      const next = await context.client.saveAgentLearningSettings(workspaceId, {
        scope,
        operationId: crypto.randomUUID(),
        expectedVersion: base.version,
        settings: { ...base.settings, [category]: mode },
      });
      if (context.ownsWorkspaceInvocation(workspaceId, invocation)) setRecord(next);
    },
    [context, workspaceId, scope],
  );

  const modes = Object.fromEntries(
    LEARNING_DESTINATIONS.map((category) => [
      category,
      record?.settings[category] ?? DEFAULT_AGENT_LEARNING[category],
    ]),
  ) as Record<AgentLearningCategory, AgentLearningMode>;

  return {
    record,
    modes,
    loading: record === null && error === null,
    error,
    reload: useCallback(() => setRetry((value) => value + 1), []),
    save,
  };
}

/** "Review first", or "Mixed" when the destinations differ. For the Learning menu item. */
export function learningSummary(modes: Record<AgentLearningCategory, AgentLearningMode>): string {
  const values = LEARNING_DESTINATIONS.map((category) => modes[category]);
  return values.every((value) => value === values[0]) ? LEARNING_MODE_LABEL[values[0]!] : "Mixed";
}

/** Why Review is empty, in one sentence: what waits here, and what doesn't. */
export function reviewEmptyLine(modes: Record<AgentLearningCategory, AgentLearningMode>): string {
  const waiting = LEARNING_DESTINATIONS.filter(
    (category) => modes[category] === "review_first",
  ).map((category) => LEARNING_DESTINATION_LABEL[category].toLocaleLowerCase());
  if (waiting.length === 3)
    return "When agents propose knowledge, instruction or skill changes, they wait here for your OK.";
  if (waiting.length > 0)
    return `Changes agents propose to ${waiting.join(" and ")} wait here for your OK. Agents save other changes on their own.`;
  return "Agents save knowledge, instruction and skill changes on their own, so nothing waits here.";
}

function ModeRow({
  label,
  description,
  value,
  disabled,
  onChange,
}: {
  label: string;
  /** One sentence: what this row governs, in the mode it is in. */
  description: string;
  value: AgentLearningMode;
  disabled: boolean;
  onChange: (mode: AgentLearningMode) => Promise<void>;
}) {
  const [pending, setPending] = useState(false);
  return (
    <SettingRow
      controlWidth="auto"
      label={label}
      description={description}
      control={
        <SegmentedControl<AgentLearningMode>
          size="sm"
          aria-label={`${label}: what agents may change`}
          options={MODES.map((mode) => ({
            value: mode,
            label: LEARNING_MODE_LABEL[mode],
          }))}
          value={value}
          disabled={disabled}
          pending={pending}
          onValueChange={async (mode) => {
            if (mode === value) return;
            setPending(true);
            try {
              await onChange(mode);
            } finally {
              setPending(false);
            }
          }}
        />
      }
    />
  );
}

function GroupRows({
  defaults,
  categories,
  canEdit,
}: {
  defaults: LearningDefaults;
  categories: AgentLearningCategory[];
  canEdit: boolean;
}) {
  if (defaults.loading) {
    return (
      <SettingRowGroup>
        {categories.map((category) => (
          <SettingRowSkeleton key={category} />
        ))}
      </SettingRowGroup>
    );
  }
  if (defaults.error && !defaults.record) {
    return (
      <Notice
        tone="failed"
        title="Couldn't load these settings"
        action={
          <Button type="button" size="sm" variant="outline" onClick={defaults.reload}>
            Try again
          </Button>
        }
        actionLayout="responsive"
      >
        {defaults.error}
      </Notice>
    );
  }
  return (
    <SettingRowGroup>
      {categories.map((category) => (
        <ModeRow
          key={category}
          label={LEARNING_DESTINATION_LABEL[category]}
          description={CONSEQUENCE[category][defaults.modes[category]]}
          value={defaults.modes[category]}
          disabled={!canEdit}
          onChange={async (mode) => {
            try {
              await defaults.save(category, mode);
              toast(
                `${LEARNING_DESTINATION_LABEL[category]}: ${LEARNING_MODE_LABEL[mode]}. Applies to new messages.`,
              );
            } catch (reason) {
              toast.error(`Couldn't change ${LEARNING_DESTINATION_LABEL[category]}`, {
                description: errorText(reason),
              });
              defaults.reload();
            }
          }}
        />
      ))}
    </SettingRowGroup>
  );
}

/** The organization identity, in the same words as Agent learning's rows. */
export function IdentityRow({ policy }: { policy: IdentityLearningPolicy }) {
  if (policy.loading) {
    return (
      <SettingRowGroup>
        <SettingRowSkeleton />
      </SettingRowGroup>
    );
  }
  if (!policy.mode) {
    return isPermissionDenied(policy.error) ? (
      <p className="text-sm text-fg-muted">
        Only organization owners and admins can change this. Ask one of them for access.
      </p>
    ) : (
      <Notice
        tone="failed"
        title="Couldn't load the organization identity setting"
        action={
          <Button type="button" size="sm" variant="outline" onClick={policy.reload}>
            Try again
          </Button>
        }
        actionLayout="responsive"
      >
        {errorText(policy.error)}
      </Notice>
    );
  }
  return (
    <SettingRowGroup>
      <ModeRow
        label="Organization identity"
        description={IDENTITY_CONSEQUENCE[policy.mode]}
        value={policy.mode}
        disabled={false}
        onChange={async (mode) => {
          try {
            await policy.save(mode);
            toast(`Organization identity: ${LEARNING_MODE_LABEL[mode]}. Applies to new messages.`);
          } catch (reason) {
            toast.error("Couldn't change Organization identity", {
              description: errorText(reason),
            });
            policy.reload();
          }
        }}
      />
    </SettingRowGroup>
  );
}

/**
 * What agents may change on their own from your Only me chats, anywhere in the
 * organization: a section of Preferences, since it is yours, not the workspace's.
 */
export function PrivateChatLearningSection({
  defaults,
  organizationName,
}: {
  defaults: LearningDefaults;
  organizationName: string | null;
}) {
  return (
    <Section
      title="Agent learning in your private chats"
      description={`Your Only me chats, in every workspace in ${organizationName ?? "your organization"}.`}
    >
      <GroupRows defaults={defaults} categories={LEARNING_DESTINATIONS} canEdit />
    </Section>
  );
}

/** Changes waiting in Knowledge > Review, for the Agent learning page. */
export interface LearningReviewSummary {
  /** Null while loading. */
  count: number | null;
  /** More than one page of something is waiting. */
  partial: boolean;
  /** Part of the queue couldn't be read, so the count may be short. */
  failed: boolean;
  onOpen: () => void;
}

function reviewValue(review: LearningReviewSummary): string | null {
  if (review.count === null) return null;
  if (review.failed) return review.count === 0 ? "Couldn't check" : `${review.count}+ waiting`;
  if (review.count === 0) return "Nothing waiting";
  return `${review.count}${review.partial ? "+" : ""} waiting`;
}

/**
 * Agent learning, the body of its settings page: this workspace's chats, and a
 * way into Review, where Review first changes wait. Your private chats' modes
 * are in Preferences, and the organization identity's on Organization > General.
 */
export function LearningSettings({
  workspaceName,
  personal,
  canManageWorkspace,
  shared,
  review,
  onOpenPrivateChats,
}: {
  workspaceName: string;
  /** A Personal workspace: its chats that aren't Only me are only its owner's. */
  personal: boolean;
  canManageWorkspace: boolean;
  /** Defaults for this workspace's chats that aren't Only me. */
  shared: LearningDefaults;
  /** Where Review first changes wait. */
  review?: LearningReviewSummary | null;
  /**
   * Opens You > Preferences, where your Only me chats' modes are. Links that
   * explain a refused change still land here, so the page says where they went.
   */
  onOpenPrivateChats?: () => void;
}) {
  return (
    <SectionStack>
      <Section
        title={personal ? `Chats in ${workspaceName}` : `Shared chats in ${workspaceName}`}
        description={
          personal
            ? "Your chats and automations here that aren't Only me. Only you are in this workspace."
            : canManageWorkspace
              ? "Everyone's shared chats and automations here."
              : "Everyone's shared chats and automations here. Only workspace admins can change this."
        }
      >
        <GroupRows
          defaults={shared}
          categories={LEARNING_DESTINATIONS}
          canEdit={canManageWorkspace}
        />
      </Section>
      {review ? (
        <Section
          title="Review"
          description="Changes agents propose under Review first wait in Knowledge › Review for your OK."
        >
          <SettingRowGroup>
            <SettingNavRow
              label="Waiting for review"
              description="Approve or dismiss them there."
              value={reviewValue(review)}
              onOpen={review.onOpen}
            />
          </SettingRowGroup>
        </Section>
      ) : null}
      {onOpenPrivateChats ? (
        <Section title="Your private chats">
          <SettingRowGroup>
            <SettingNavRow
              label="Agent learning in your private chats"
              description="Your Only me chats, in every workspace. Set in Preferences."
              onOpen={onOpenPrivateChats}
            />
          </SettingRowGroup>
        </Section>
      ) : null}
      <InlineHelp icon>
        A chat or schedule can use its own settings. Change them in the chat's Settings tab or on
        the schedule.
      </InlineHelp>
    </SectionStack>
  );
}
