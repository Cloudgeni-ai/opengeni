import type { ConnectionMetadata } from "@opengeni/sdk";
import { OpenGeniApiError } from "@opengeni/sdk/browser";
import { UnplugIcon } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { useAppContext } from "@opengeni/react/app/app-context";
import { DestructiveConfirm } from "@opengeni/react/app/components/ui/destructive-confirm";
import { DropdownMenuItem } from "@opengeni/react/ui/dropdown-menu";
import { Field } from "@opengeni/react/ui/field";
import { FormDialog } from "@opengeni/react/ui/form-dialog";
import { MoreMenu, RowButton } from "@opengeni/react/ui/page-actions";
import { SegmentedControl } from "@opengeni/react/ui/segmented-control";
import { SecretInput } from "@/components/ui/secret-field";
import { SettingRow, SettingRowGroup } from "@opengeni/react/ui/setting-row";
import {
  invalidateModelSettingsQueries,
  MODEL_SETTINGS_STALE_TIME_MS,
  useSharedQuery,
} from "@opengeni/react/app/lib/shared-query";

/* ----------------------------------------------------------------------------
   A workspace's own OpenAI API key for GPT-Live voice: an API-key connection
   like the other bring-your-own-key providers, with the API region it is sent
   to. "eu" sends the key and the call to OpenAI's EU data residency host, so
   the key must belong to a project with EU data residency. Once connected,
   the "Your OpenAI" GPT-Live models appear in the voice model menu, billed to
   that OpenAI account.
   -------------------------------------------------------------------------- */

const OPENAI_LIVE_DOMAIN = "api.openai.com";
const OPENAI_LIVE_ROLE = "openai_live";

type Region = "us" | "eu";

const REGION_OPTIONS = [
  { value: "us", label: "Default" },
  { value: "eu", label: "EU" },
] as const;

function isOpenAiLiveConnection(connection: ConnectionMetadata): boolean {
  return (
    connection.subjectId === null &&
    connection.kind === "api_key" &&
    connection.providerDomain === OPENAI_LIVE_DOMAIN &&
    connection.metadata.credentialRole === OPENAI_LIVE_ROLE &&
    connection.status !== "revoked"
  );
}

function connectionRegion(connection: ConnectionMetadata | null): Region {
  return connection?.metadata.region === "eu" ? "eu" : "us";
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof OpenGeniApiError) {
    try {
      const body = JSON.parse(error.body);
      if (typeof body.error?.message === "string") return body.error.message;
    } catch {
      /* Keep the SDK message when the body has no structured error. */
    }
  }
  return error instanceof Error ? error.message : fallback;
}

/** One workspace's own OpenAI key for GPT-Live voice. */
export function OpenAiLiveVoiceConnection({
  workspaceId,
  canManage,
  onConnectionChange,
}: {
  workspaceId: string;
  canManage: boolean;
  onConnectionChange?: () => void;
}) {
  const { client } = useAppContext();
  const query = useSharedQuery(
    client,
    ["model-settings", "openai-live-connection", workspaceId],
    () => client.listConnections(workspaceId),
    { staleTimeMs: MODEL_SETTINGS_STALE_TIME_MS },
  );
  const connection = (query.data ?? []).find(isOpenAiLiveConnection) ?? null;
  const [keyOpen, setKeyOpen] = useState(false);
  const [disconnectOpen, setDisconnectOpen] = useState(false);
  const [key, setKey] = useState("");
  const [region, setRegion] = useState<Region>("us");

  function refresh() {
    void invalidateModelSettingsQueries(client);
    onConnectionChange?.();
  }

  function openDialog() {
    setRegion(connectionRegion(connection));
    setKeyOpen(true);
  }

  async function saveKey() {
    const apiKey = key.trim();
    if (!apiKey) return false;
    const metadata = { credentialRole: OPENAI_LIVE_ROLE, credentialLabel: "OpenAI", region };
    const operationId = crypto.randomUUID();
    try {
      if (connection) {
        await client.updateConnection(workspaceId, connection.id, {
          status: "active",
          credential: { apiKey },
          metadata,
          expectedVersion: connection.version,
          operationId,
        });
      } else {
        await client.createConnection(workspaceId, {
          providerDomain: OPENAI_LIVE_DOMAIN,
          kind: "api_key",
          subjectId: null,
          credential: { apiKey },
          grantedScopes: [],
          metadata,
          operationId,
        });
      }
    } catch (error) {
      throw new Error(errorMessage(error, "Could not save the OpenAI key"), { cause: error });
    }
    refresh();
    toast.success("OpenAI connected for voice");
  }

  async function disconnect() {
    if (!connection) return;
    try {
      await client.deleteConnection(workspaceId, connection.id);
    } catch (error) {
      throw new Error(errorMessage(error, "Could not disconnect OpenAI"), { cause: error });
    }
    refresh();
  }

  const description = query.error
    ? query.error.message
    : connection
      ? connection.status === "active"
        ? connectionRegion(connection) === "eu"
          ? "Connected with this workspace's own key, on OpenAI's EU data residency endpoint. GPT-Live voices are billed to its OpenAI account."
          : "Connected with this workspace's own key. GPT-Live voices are billed to its OpenAI account."
        : "This key needs to be replaced before GPT-Live voices work again."
      : "Connect an OpenAI API key to talk with GPT-Live voices billed to your own OpenAI account.";

  return (
    <SettingRowGroup>
      <SettingRow
        label="OpenAI"
        description={description}
        control={
          canManage ? (
            <div className="flex items-center gap-2">
              <RowButton onClick={openDialog} disabled={query.loading}>
                {connection ? "Replace key" : "Connect"}
              </RowButton>
              {connection ? (
                <MoreMenu label="More actions for OpenAI" quiet>
                  <DropdownMenuItem variant="destructive" onSelect={() => setDisconnectOpen(true)}>
                    <UnplugIcon />
                    Disconnect
                  </DropdownMenuItem>
                </MoreMenu>
              ) : null}
            </div>
          ) : undefined
        }
      />
      <FormDialog
        open={keyOpen}
        onOpenChange={(open) => {
          setKeyOpen(open);
          if (!open) setKey("");
        }}
        size="sm"
        title={connection ? "Replace the OpenAI key" : "Connect OpenAI for voice"}
        description="Voice sessions started after this use the new key."
        submitLabel={connection ? "Replace key" : "Connect"}
        pendingLabel="Saving…"
        submitDisabled={!key.trim()}
        onSubmit={saveKey}
        onSubmitted={() => {
          setKeyOpen(false);
          setKey("");
        }}
      >
        <Field
          label="API key"
          hint="Create one in your OpenAI project settings. It's stored encrypted and never shown again."
        >
          <SecretInput
            value={key}
            autoComplete="off"
            aria-label="OpenAI API key"
            onChange={(event) => setKey(event.target.value)}
          />
        </Field>
        <Field
          label="Region"
          hint={
            region === "eu"
              ? "Calls go to OpenAI's EU data residency endpoint. The key's project must have EU data residency, and only models OpenAI lists there are offered."
              : "Calls go to OpenAI's default endpoint."
          }
        >
          <SegmentedControl
            aria-label="OpenAI region"
            size="sm"
            options={REGION_OPTIONS}
            value={region}
            onValueChange={(value) => setRegion(value)}
          />
        </Field>
      </FormDialog>
      <DestructiveConfirm
        open={disconnectOpen}
        onOpenChange={setDisconnectOpen}
        title="Disconnect OpenAI voice?"
        consequences={[
          "GPT-Live voices billed to this workspace's OpenAI account stop working for new voice sessions.",
          "The saved API key is removed from Opengeni. You can reconnect with a valid key.",
        ]}
        confirmLabel="Disconnect"
        pendingLabel="Disconnecting…"
        onConfirm={disconnect}
      />
    </SettingRowGroup>
  );
}
