/**
 * The agent page's Can use (docs/agents.md): Allow, Ask first or Block per
 * tool in its chats, for any connection. Only connections with a rule are
 * listed, each with its logo; Add connection picks a connection (or one of its
 * tools) and a choice. A cloud with more than one workspace identity also
 * gets a row choosing the one its chats use. Each change saves on its own.
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { PlusIcon } from "lucide-react";
import type {
  Agent,
  AgentCloudIdentities,
  AgentCloudIdentityChoice,
  AgentToolPermission,
  AgentToolPermissionRule,
  CapabilityCatalogItem,
} from "@opengeni/sdk";

import { AGENT_BUILT_IN_GITHUB_CONNECTOR, GITHUB_REST_TOOL_NAMES } from "@opengeni/contracts";

import { Button } from "../../../ui/button";
import { DetailSection } from "../../../ui/detail-sheet";
import { IconButton } from "../../../ui/icon-button";
import { CloudMark } from "../../../ui/cloud-marks";
import { LogoTile } from "../../../ui/logo-tile";
import { SelectMenu } from "../../../ui/select-menu";
import { SettingRow, SettingRowSkeleton, useSettingRowField } from "../../../ui/setting-row";
import { useAppContext } from "../../app-context";
import { connectionLogoResolver } from "../../lib/composer-connectors";
import { connectionLogos } from "../../lib/connection-logos";
import { FIRST_PARTY_CAPABILITY_LOGOS } from "../capabilities/capability-logo-source";
import { PermissionSelect } from "../capabilities/connector-tool-permissions";
import {
  canUseToolPermission,
  canUseTools,
  withAgentToolRules,
  type CanUseTool,
  type ListedTool,
} from "./agent-tool-names";
import { useAgentSave } from "./agent-save-queue";

/** The rule key a connection is named by: its provider's domain, else its server id. */
export function agentConnectorKey(
  item: Pick<CapabilityCatalogItem, "id" | "providerDomain" | "connectionRef" | "tools">,
): string {
  const domain = item.connectionRef?.providerDomain ?? null;
  if (domain) return domain;
  return item.tools.find((tool) => tool.kind === "mcp")?.id ?? item.id;
}

/** The rules with one connector's choice for one tool (`*`: all its tools) set, or cleared with null. */
export function withAgentRule(
  rules: readonly AgentToolPermissionRule[],
  connector: string,
  tool: string,
  permission: AgentToolPermission | null,
): AgentToolPermissionRule[] {
  const rest = rules.filter((rule) => !(rule.connector === connector && rule.tool === tool));
  return permission === null ? rest : [...rest, { connector, tool, permission }];
}

/** One thing a rule can name: a connection (all its accounts) or Opengeni's own GitHub tools. */
export interface CanUseConnection {
  /** The rule key: a provider domain, a server id, or `*`. */
  key: string;
  name: string;
  logo: string | null;
  /** The catalog entries behind it, whose tools it lists. */
  itemIds: string[];
  /** What applies without a rule. */
  defaultLabel: string;
}

const CONNECTION_DEFAULT = "Connection's approvals";

function canUseTarget(item: CapabilityCatalogItem): boolean {
  return item.enabled && item.kind === "mcp" && item.source !== "built_in";
}

/**
 * Every connection a rule can name, one per rule key (two accounts of one
 * provider share it), with the logo the Connectors picker shows. Opengeni's
 * own GitHub tools are named by `github.com`, so they come last unless a
 * GitHub connection already covers that key.
 */
export function canUseConnections(
  catalog: readonly CapabilityCatalogItem[],
  assetUrl: (path: string | null) => string | null,
): CanUseConnection[] {
  const logoFor = connectionLogoResolver(catalog, assetUrl);
  const byKey = new Map<string, CanUseConnection>();
  for (const item of catalog.filter(canUseTarget)) {
    const key = agentConnectorKey(item);
    const logo = logoFor(item, item.connectionRef?.providerDomain ?? item.providerDomain);
    const known = byKey.get(key);
    if (known) {
      known.itemIds.push(item.id);
      known.logo ??= logo;
      continue;
    }
    byKey.set(key, {
      key,
      name: item.name,
      logo,
      itemIds: [item.id],
      defaultLabel: CONNECTION_DEFAULT,
    });
  }
  if (!byKey.has(AGENT_BUILT_IN_GITHUB_CONNECTOR)) {
    byKey.set(AGENT_BUILT_IN_GITHUB_CONNECTOR, {
      key: AGENT_BUILT_IN_GITHUB_CONNECTOR,
      name: "GitHub",
      logo: FIRST_PARTY_CAPABILITY_LOGOS["api:github-app"] ?? null,
      itemIds: [],
      defaultLabel: "Default",
    });
  }
  return [...byKey.values()];
}

/**
 * The connections that have a rule, in list order. A rule for a connection
 * not listed (another person's, or not set up yet, such as a ready-made
 * agent's suggestion) still shows, named by its key, so it can be changed or
 * removed.
 */
export function ruledConnections(
  connections: readonly CanUseConnection[],
  rules: readonly AgentToolPermissionRule[],
  logoForDomain: (domain: string) => string | null = () => null,
): CanUseConnection[] {
  const ruled = new Set(rules.map((rule) => rule.connector));
  const listed = connections.filter((connection) => ruled.has(connection.key));
  const known = new Set(connections.map((connection) => connection.key));
  const unlisted = [...ruled]
    .filter((key) => !known.has(key))
    .map((key) => ({
      key,
      name: key === "*" ? "Every connection" : key,
      logo: key === "*" ? null : logoForDomain(key),
      itemIds: [],
      defaultLabel: CONNECTION_DEFAULT,
    }));
  return [...listed, ...unlisted];
}

function ConnectionLogo({ connection }: { connection: Pick<CanUseConnection, "name" | "logo"> }) {
  return <LogoTile size="sm" src={connection.logo} name={connection.name} />;
}

/** One connection's rules: all its tools, then any tool set on its own, by readable name. */
function CanUseRuleRow({
  connection,
  loadTools,
  rules,
  disabled,
  onChange,
}: {
  connection: CanUseConnection;
  loadTools: () => Promise<ListedTool[]>;
  rules: readonly AgentToolPermissionRule[];
  disabled: boolean;
  /** An edit of the newest saved rules, made when the save runs. */
  onChange: (
    edit: (rules: readonly AgentToolPermissionRule[]) => AgentToolPermissionRule[],
  ) => void;
}) {
  const { key, name, defaultLabel } = connection;
  const own = rules.filter((rule) => rule.connector === key);
  const all = own.find((rule) => rule.tool === "*")?.permission;
  const toolRules = own.filter((rule) => rule.tool !== "*");
  const [open, setOpen] = useState(false);
  const toolsId = useId();
  const [tools, setTools] = useState<ListedTool[] | null>(null);
  // Read once, the first time the list opens.
  const loadToolsOnce = useRef(loadTools);
  loadToolsOnce.current = loadTools;
  const requested = useRef(false);
  useEffect(() => {
    if (!open || requested.current) return;
    requested.current = true;
    loadToolsOnce.current().then(setTools, () => setTools([]));
  }, [open]);
  // Ruled tools first, then the rest it lists; one row per action.
  const toolRows = canUseTools(key, [
    ...toolRules.map((rule) => ({ name: rule.tool })),
    ...(open ? (tools ?? []) : []),
  ]);
  return (
    <SettingRow
      data-agent-can-use={key}
      label={
        <span className="flex min-w-0 items-center gap-2">
          <ConnectionLogo connection={connection} />
          <span className="min-w-0 break-words">{name}</span>
        </span>
      }
      description={
        <button
          type="button"
          className="text-xs text-og-fg-muted underline decoration-og-fg/25 underline-offset-2 hover:decoration-og-fg"
          aria-expanded={open}
          aria-controls={toolsId}
          onClick={() => setOpen((value) => !value)}
        >
          {open ? "Hide tools" : "Choose per tool"}
        </button>
      }
      controlWidth="select"
      control={
        <PermissionSelect
          label={`${name}: all tools`}
          value={all ?? "default"}
          disabled={disabled}
          resetLabel={all ? "Remove" : defaultLabel}
          onChange={(permission) =>
            onChange((current) => withAgentRule(current, key, "*", permission))
          }
        />
      }
    >
      {toolRows.length > 0 || open ? (
        <div id={toolsId} className="flex min-w-0 flex-col">
          {toolRows.map((tool) => {
            const value = canUseToolPermission(toolRules, key, tool);
            return (
              <SettingRow
                key={tool.key}
                data-agent-can-use-tool={tool.key}
                label={tool.label}
                controlWidth="select"
                control={
                  <PermissionSelect
                    label={`${name}: ${tool.label}`}
                    value={value ?? "default"}
                    disabled={disabled}
                    resetLabel={value ? "Remove" : all ? "Same as all tools" : defaultLabel}
                    onChange={(permission) =>
                      onChange((current) =>
                        withAgentToolRules(current, key, tool.names, permission),
                      )
                    }
                  />
                }
              />
            );
          })}
          {open && tools === null ? <SettingRowSkeleton /> : null}
        </div>
      ) : null}
    </SettingRow>
  );
}

const ALL_TOOLS = "*";

/** Add connection: a connection (with its logo), all its tools or one, then the choice. */
export function AddCanUseRule({
  connections,
  loadTools,
  disabled,
  onAdd,
  onCancel,
}: {
  connections: readonly CanUseConnection[];
  loadTools: (connection: CanUseConnection) => Promise<ListedTool[]>;
  disabled: boolean;
  /** `tools`: every name the chosen row covers, or `*` for all its tools. */
  onAdd: (connector: string, tools: string[], permission: AgentToolPermission) => void;
  onCancel: () => void;
}) {
  const [key, setKey] = useState<string | null>(null);
  const [tool, setTool] = useState(ALL_TOOLS);
  const [tools, setTools] = useState<{
    key: string;
    rows: CanUseTool[];
  } | null>(null);
  const connection = connections.find((entry) => entry.key === key);
  const loadToolsRef = useRef(loadTools);
  loadToolsRef.current = loadTools;
  useEffect(() => {
    if (!connection) return;
    let live = true;
    loadToolsRef.current(connection).then(
      (listed) =>
        live &&
        setTools({
          key: connection.key,
          rows: canUseTools(connection.key, listed),
        }),
      () => live && setTools({ key: connection.key, rows: [] }),
    );
    return () => {
      live = false;
    };
  }, [connection]);
  const toolRows = tools && tools.key === key ? tools.rows : null;
  return (
    <div data-agent-add-rule="" className="flex flex-wrap items-center gap-2 py-3">
      <SelectMenu
        variant="combobox"
        aria-label="Connection"
        name="connection"
        size="sm"
        className="w-full sm:w-60"
        value={key}
        placeholder="Choose a connection"
        searchPlaceholder="Search connections"
        disabled={disabled}
        options={connections.map((entry) => ({
          value: entry.key,
          label: entry.name,
          leading: <ConnectionLogo connection={entry} />,
          keywords: [entry.key],
        }))}
        onValueChange={(next) => {
          setKey(next);
          setTool(ALL_TOOLS);
        }}
      />
      {connection ? (
        <SelectMenu
          variant="combobox"
          aria-label="Tool"
          name="tool"
          size="sm"
          className="w-full sm:w-48"
          value={tool}
          searchPlaceholder="Search tools"
          disabled={disabled}
          loading={toolRows === null}
          loadingLabel="Loading tools…"
          options={[
            { value: ALL_TOOLS, label: "All tools" },
            ...(toolRows ?? []).map((row) => ({
              value: row.key,
              label: row.label,
              keywords: row.names,
            })),
          ]}
          onValueChange={setTool}
        />
      ) : null}
      {connection ? (
        <SelectMenu<AgentToolPermission>
          aria-label="Choice"
          name="permission"
          size="sm"
          className="w-full sm:w-36"
          value={null}
          placeholder="Choose"
          disabled={disabled}
          options={[
            {
              value: "allow",
              label: "Allow",
              description: "Run without asking.",
            },
            {
              value: "ask",
              label: "Ask first",
              description: "Review each action before it runs.",
            },
            {
              value: "block",
              label: "Block",
              description: "Do not run this action.",
            },
          ]}
          onValueChange={(permission) =>
            onAdd(
              connection.key,
              tool === ALL_TOOLS
                ? [ALL_TOOLS]
                : (toolRows?.find((row) => row.key === tool)?.names ?? [tool]),
              permission,
            )
          }
        />
      ) : null}
      <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
        Cancel
      </Button>
    </div>
  );
}

const CLOUD_NAMES: Record<AgentCloudIdentityChoice["cloud"], string> = {
  aws: "AWS",
  azure: "Azure",
  gcp: "Google Cloud",
};

/** The agent's choices with `cloud` set to `identityId`, or back to the default. */
export function withAgentCloudIdentity(
  current: AgentCloudIdentities,
  cloud: AgentCloudIdentityChoice["cloud"],
  identityId: string | null,
): AgentCloudIdentities {
  const next = { ...current };
  if (identityId) next[cloud] = identityId;
  else delete next[cloud];
  return next;
}

/** The clouds where this agent has a choice: more than one workspace identity. */
function cloudsToChoose(
  identities: readonly AgentCloudIdentityChoice[],
  chosen: AgentCloudIdentities,
) {
  return (["aws", "azure", "gcp"] as const).filter(
    (cloud) =>
      identities.filter((identity) => identity.cloud === cloud).length > 1 ||
      identities.some((identity) => identity.cloud === cloud && identity.id === chosen[cloud]),
  );
}

/** The extra option that clears a pin on the identity that is now the default. */
const FOLLOW_DEFAULT = "follow-default";

/** The row's picker, described by the row's state line (Pinned, Paused) on focus. */
function CloudIdentityPicker(props: Omit<Parameters<typeof SelectMenu>[0], "aria-describedby">) {
  const field = useSettingRowField();
  return <SelectMenu {...props} aria-describedby={field?.describedBy} />;
}

/**
 * One row per cloud with more than one identity (or with this agent's own
 * choice), like a connection's row (logo and name): the identity this agent's
 * chats (and the chats they start) use. Each identity is listed once; the
 * workspace default is marked Default, and choosing it follows the default.
 * An agent whose own choice has since become the default shows Pinned, with
 * one extra option to follow the default instead. Clouds with one identity
 * and no choice need no row.
 */
function CloudIdentityRows({
  identities,
  chosen,
  disabled,
  onChange,
}: {
  identities: readonly AgentCloudIdentityChoice[];
  chosen: AgentCloudIdentities;
  disabled: boolean;
  onChange: (cloud: AgentCloudIdentityChoice["cloud"], identityId: string | null) => void;
}) {
  return cloudsToChoose(identities, chosen).map((cloud) => {
    const ofCloud = identities.filter((identity) => identity.cloud === cloud);
    const fallback = ofCloud.find((identity) => identity.default);
    const own = ofCloud.find((identity) => identity.id === chosen[cloud]);
    // Pinned on the identity that is the default now: it stays on it when the
    // default changes, unlike following the default.
    const pinnedOnDefault = own !== undefined && own.id === fallback?.id;
    const used = own ?? fallback;
    const label = `${CLOUD_NAMES[cloud]} identity`;
    const options = ofCloud.map((identity) => ({
      value: identity.id,
      label: identity.name,
      ...(identity.default ? { description: "Default" } : {}),
      ...(!identity.enabled ? { meta: "Paused" } : {}),
    }));
    // The state goes under the row's label, which wraps: a long name in the
    // closed picker truncates, and must not hide it.
    const state = [
      ...(pinnedOnDefault ? ["Pinned: stays on it if the default changes."] : []),
      ...(used && !used.enabled ? ["Paused: chats get no access until it is resumed."] : []),
    ];
    return (
      <SettingRow
        key={cloud}
        data-agent-cloud-identity={cloud}
        label={
          <span className="flex min-w-0 items-center gap-2">
            <LogoTile size="sm" icon={<CloudMark cloud={cloud} />} />
            <span className="min-w-0 break-words">{label}</span>
          </span>
        }
        description={state.length > 0 ? state.join(" ") : undefined}
        controlWidth="select"
        control={
          <CloudIdentityPicker
            aria-label={label}
            name={`cloud-identity-${cloud}`}
            size="sm"
            showMetaInTrigger={false}
            value={own?.id ?? fallback?.id ?? ""}
            disabled={disabled}
            options={
              pinnedOnDefault
                ? [
                    ...options,
                    {
                      value: FOLLOW_DEFAULT,
                      label: "Follow the default",
                      description: "Uses whichever identity is the default",
                    },
                  ]
                : options
            }
            onValueChange={(value) => {
              // Picking what is already chosen changes nothing.
              if (value === (own?.id ?? fallback?.id)) return;
              onChange(cloud, value === FOLLOW_DEFAULT || value === fallback?.id ? null : value);
            }}
          />
        }
      />
    );
  });
}

export function AgentCanUse({
  agent,
  workspaceId,
  onSaved,
  onError,
}: {
  agent: Agent;
  workspaceId: string;
  onSaved: (agent: Agent) => void;
  onError: (error: unknown) => void;
}) {
  const { client } = useAppContext();
  const saveAgent = useAgentSave(agent, workspaceId);
  const [catalog, setCatalog] = useState<CapabilityCatalogItem[] | null>(null);
  const [cloudIdentities, setCloudIdentities] = useState<AgentCloudIdentityChoice[]>([]);
  const [adding, setAdding] = useState(false);
  useEffect(() => {
    let live = true;
    client.listCapabilities(workspaceId).then(
      (response) => live && setCatalog(response.items),
      () => live && setCatalog([]),
    );
    // Without them (an older server or client, or none) there is nothing to choose.
    Promise.resolve()
      .then(() => client.listAgentCloudIdentities(workspaceId))
      .then(
        (identities) => live && setCloudIdentities(identities),
        () => undefined,
      );
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  const assetUrl = useMemo(() => (path: string | null) => client.catalogAssetUrl(path), [client]);
  const connections = useMemo(
    () => (catalog ? canUseConnections(catalog, assetUrl) : null),
    [assetUrl, catalog],
  );
  const ruled = useMemo(() => {
    if (!catalog || !connections) return null;
    return ruledConnections(
      connections,
      agent.toolPermissions,
      connectionLogos(catalog, assetUrl).forDomain,
    );
  }, [agent.toolPermissions, assetUrl, catalog, connections]);
  const loadTools = async (connection: CanUseConnection): Promise<ListedTool[]> => {
    const lists = await Promise.all(
      connection.itemIds.map((id) =>
        client.getConnectorToolPermissions(workspaceId, id).then((response) =>
          response.tools.map((tool) => ({
            name: tool.name,
            title: tool.title,
          })),
        ),
      ),
    );
    // A github.com rule also covers Opengeni's own GitHub tools.
    const builtIn =
      connection.key === AGENT_BUILT_IN_GITHUB_CONNECTOR
        ? GITHUB_REST_TOOL_NAMES.map((name) => ({ name }))
        : [];
    return [...lists.flat(), ...builtIn];
  };
  // One change at a time: each saves at the version the last one returned.
  const [saving, setSaving] = useState(false);
  const save = async (
    edit: (rules: readonly AgentToolPermissionRule[]) => AgentToolPermissionRule[],
  ) =>
    saveChange((current) => ({
      toolPermissions: edit(current.toolPermissions),
    }));
  const saveChange = async (change: Parameters<typeof saveAgent>[0]) => {
    setSaving(true);
    try {
      onSaved(await saveAgent(change));
      return true;
    } catch (error) {
      onError(error);
      return false;
    } finally {
      setSaving(false);
    }
  };
  const canEdit = agent.viewer.canEdit;
  return (
    <DetailSection
      title="Can use"
      description="Choose which connections ask first or are blocked in this agent's chats."
      actionWidth="icon"
      action={
        canEdit && !adding ? (
          <IconButton
            label="Add connection"
            disabled={catalog === null}
            onClick={() => setAdding(true)}
            data-agent-can-use-add=""
          >
            <PlusIcon />
          </IconButton>
        ) : undefined
      }
    >
      {ruled === null ? <SettingRowSkeleton /> : null}
      {ruled?.length === 0 &&
      !adding &&
      cloudsToChoose(cloudIdentities, agent.cloudIdentities ?? {}).length === 0 ? (
        <p className="m-0 text-sm text-og-fg-muted">Each connection uses its own approvals.</p>
      ) : null}
      {ruled?.map((connection) => (
        <CanUseRuleRow
          key={connection.key}
          connection={connection}
          loadTools={() => loadTools(connection)}
          rules={agent.toolPermissions}
          disabled={!canEdit || saving}
          onChange={(edit) => void save(edit)}
        />
      ))}
      {adding && connections ? (
        <AddCanUseRule
          connections={connections}
          loadTools={loadTools}
          disabled={saving}
          onCancel={() => setAdding(false)}
          onAdd={(connector, tools, permission) =>
            void save((current) => withAgentToolRules(current, connector, tools, permission)).then(
              (saved) => saved && setAdding(false),
            )
          }
        />
      ) : null}
      <CloudIdentityRows
        identities={cloudIdentities}
        chosen={agent.cloudIdentities ?? {}}
        disabled={!canEdit || saving}
        onChange={(cloud, identityId) =>
          void saveChange((current) => ({
            cloudIdentities: withAgentCloudIdentity(
              current.cloudIdentities ?? {},
              cloud,
              identityId,
            ),
          }))
        }
      />
    </DetailSection>
  );
}
