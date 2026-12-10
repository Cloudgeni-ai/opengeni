import {
  CompatibleModelName,
  googleServiceAccountKeyOf,
  vertexAiBaseUrl,
  vertexAiEndpointOf,
  vertexAiModelId,
  type GoogleServiceAccountKey,
} from "@opengeni/contracts";
import { UploadIcon } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { SecretInput } from "@/components/ui/secret-field";
import type { ConnectCompatibleEndpoint } from "@/components/models/organization-compatible-endpoints";
import { providerRefusalText } from "@/components/organization-model-provider-connection";
import {
  beginIntegrationConnect,
  integrationConnectErrorOutcome,
} from "@opengeni/react/app/lib/integration-connect-analytics";
import { ModelsFormPage, ProviderTile } from "@opengeni/react/app/components/models/models-ui";
import { Button } from "@opengeni/react/ui/button";
import { Field, FieldStack, TextInput } from "@opengeni/react/ui/field";

/* ----------------------------------------------------------------------------
   Google Vertex AI: Gemini and the other models a Google Cloud project serves,
   billed to that project. It is an OpenAI-compatible endpoint at a Vertex AI
   address that signs in with a service account key file instead of an API
   key, so it is saved, listed and managed as a custom endpoint. This step
   only asks for what Google calls things: the key file, the project and the
   region.
   -------------------------------------------------------------------------- */

/** How the Connect provider list names Vertex AI. */
export const VERTEX_AI_CHOICE = {
  title: "Google Vertex AI",
  summary: "Pay per token through your Google Cloud project",
  note: "Gemini with your Google Cloud billing and credits",
} as const;

/** The largest key an endpoint stores. A service account key file is about 2,400 characters. */
const KEY_FILE_MAX_CHARACTERS = 8192;

/** A pasted or chosen service account key file, or null when it isn't one. */
export function readServiceAccountKeyFile(text: string): GoogleServiceAccountKey | null {
  return text.trim().length > KEY_FILE_MAX_CHARACTERS ? null : googleServiceAccountKeyOf(text);
}

/** What the fields make: the endpoint to connect, or null while they are incomplete. */
export function vertexAiEndpointRequest(input: {
  keyFile: string;
  project: string;
  location: string;
  model: string;
  label: string;
}): { baseUrl: string; apiKey: string; model: string; api: "chat"; label: string } | null {
  if (!readServiceAccountKeyFile(input.keyFile)) return null;
  const baseUrl = vertexAiBaseUrl({ project: input.project, location: input.location });
  if (!vertexAiEndpointOf(baseUrl)) return null;
  const model = CompatibleModelName.safeParse(vertexAiModelId(input.model.trim()));
  const label = input.label.trim();
  if (!input.model.trim() || !model.success || label.length > 60) return null;
  return {
    baseUrl,
    apiKey: input.keyFile.trim(),
    model: model.data,
    api: "chat",
    label: label || "Vertex AI",
  };
}

/**
 * Connect Google Vertex AI for the organization or for one workspace
 * (`connect`). The API signs in to Google with the key file and sends a short
 * test message before anything is saved.
 */
export function VertexAiConnectPage({
  connect,
  fields,
  blockedReason,
  onClose,
  onConnected,
  afterSave,
}: {
  connect: ConnectCompatibleEndpoint;
  /** Fields above Vertex AI's own: who can use it, or which workspace it belongs to. */
  fields?: ReactNode;
  /** Why it can't be connected yet (a choice above is incomplete). */
  blockedReason?: string | null;
  onClose: () => void;
  onConnected: (connectionId: string) => void;
  /** Runs once it is saved, before its page opens (the form stays pending). */
  afterSave?: ((connectionId: string) => Promise<void>) | undefined;
}) {
  const [keyFile, setKeyFile] = useState("");
  const [project, setProject] = useState("");
  const [projectEdited, setProjectEdited] = useState(false);
  const [location, setLocation] = useState("global");
  const [model, setModel] = useState("");
  const [label, setLabel] = useState("");
  const [checked, setChecked] = useState({ project: false, location: false, model: false });
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const operation = useRef<{ signature: string; id: string } | null>(null);
  const connectedId = useRef<string | null>(null);

  const key = readServiceAccountKeyFile(keyFile);
  // Each is checked on its own, so the error sits under the field that is wrong.
  const projectValid = Boolean(vertexAiEndpointOf(vertexAiBaseUrl({ project, location: "" })));
  const locationValid = Boolean(
    vertexAiEndpointOf(vertexAiBaseUrl({ project: "project", location })),
  );
  const modelValid = CompatibleModelName.safeParse(vertexAiModelId(model.trim())).success;
  const request = vertexAiEndpointRequest({ keyFile, project, location, model, label });

  /** Takes a key file's text, and its project when the project hasn't been typed. */
  const takeKeyFile = (text: string) => {
    setKeyFile(text);
    setError(null);
    const read = readServiceAccountKeyFile(text);
    if (read?.projectId && !projectEdited) setProject(read.projectId);
  };

  return (
    <ModelsFormPage
      connectStep
      headerAside={<ProviderTile provider="google_vertex" />}
      title="Connect Google Vertex AI"
      description="Use Gemini and the other models your Google Cloud project serves through Vertex AI. Usage is billed to that project, so it draws on its credits and commitments."
      onClose={onClose}
      submitLabel="Connect Vertex AI"
      pendingLabel="Checking connection…"
      submitDisabled={!request || Boolean(blockedReason)}
      disabledReason={blockedReason ?? undefined}
      footerStart="We’ll sign in to Google and send a short test message before saving."
      error={error}
      onPendingChange={setPending}
      onSubmit={async () => {
        if (!request) return false;
        setError(null);
        const signature = JSON.stringify(request);
        if (operation.current?.signature !== signature)
          operation.current = { signature, id: crypto.randomUUID() };
        const operationId = operation.current.id;
        const journey = beginIntegrationConnect("openai_compatible", "api_key");
        try {
          const created = await connect(request, operationId);
          journey.finish("connected");
          operation.current = null;
          connectedId.current = created.id;
          await afterSave?.(created.id);
          toast.success(`${created.title} connected`);
          return true;
        } catch (failure) {
          journey.finish(integrationConnectErrorOutcome(failure));
          setError(providerRefusalText(failure));
          return false;
        }
      }}
      onSubmitted={() => {
        if (connectedId.current) onConnected(connectedId.current);
      }}
    >
      <FieldStack>
        {fields}
        <Field
          label="Service account key"
          hint={
            key
              ? `Signs in as ${key.clientEmail}. It is stored encrypted and never shown again.`
              : "In Google Cloud, create a service account with the Vertex AI User role, then add a JSON key under Keys. Paste the file’s contents or choose the file."
          }
          error={
            keyFile.trim() && !key
              ? "That isn’t a service account key file. Use the JSON file Google Cloud downloads when you add a key."
              : undefined
          }
          required
        >
          <div className="grid min-w-0 gap-2">
            <SecretInput
              multiline
              rows={4}
              value={keyFile}
              placeholder={'{ "type": "service_account", … }'}
              aria-label="Service account key file"
              disabled={pending}
              onChange={(event) => takeKeyFile(event.target.value)}
            />
            <div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pending}
                onClick={() => fileInput.current?.click()}
                className="pointer-coarse:h-11"
              >
                <UploadIcon aria-hidden="true" />
                Choose key file
              </Button>
              <input
                ref={fileInput}
                type="file"
                accept="application/json,.json"
                className="sr-only"
                tabIndex={-1}
                aria-hidden="true"
                onChange={async (event) => {
                  const file = event.target.files?.[0];
                  // Choosing the same file again after an edit reads it again.
                  event.target.value = "";
                  if (!file) return;
                  // Anything larger is not a key file; show the usual error without reading it.
                  takeKeyFile(file.size > KEY_FILE_MAX_CHARACTERS ? "{}" : await file.text());
                }}
              />
            </div>
          </div>
        </Field>
        <Field
          label="Project ID"
          hint="The Google Cloud project that pays for the usage. The Vertex AI API must be enabled in it."
          error={
            checked.project && project.trim() && !projectValid
              ? "Enter the project’s ID, like my-project-123, not its name or number."
              : undefined
          }
          required
        >
          <TextInput
            mono
            value={project}
            placeholder="my-project-123"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            disabled={pending}
            onChange={(event) => {
              setProject(event.target.value);
              setProjectEdited(true);
              setError(null);
            }}
            onBlur={() => setChecked((current) => ({ ...current, project: true }))}
          />
        </Field>
        <Field
          label="Region"
          hint="global works for most models. Use eu or us to keep requests in that area, or a region such as europe-west4 for a model offered there."
          error={
            checked.location && location.trim() && !locationValid
              ? "Enter global or a Google Cloud region, like us-central1."
              : undefined
          }
          required
        >
          <TextInput
            mono
            value={location}
            placeholder="global"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            disabled={pending}
            onChange={(event) => {
              setLocation(event.target.value);
              setError(null);
            }}
            onBlur={() => setChecked((current) => ({ ...current, location: true }))}
          />
        </Field>
        <Field
          label="Model ID"
          hint="As Vertex AI names it, like google/gemini-3.8-flash. You can add more models after connecting."
          error={
            checked.model && model.trim() && !modelValid
              ? "Enter the model ID exactly as Vertex AI lists it."
              : undefined
          }
          required
        >
          <TextInput
            mono
            value={model}
            placeholder="google/gemini-3.8-flash"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            disabled={pending}
            onChange={(event) => {
              setModel(event.target.value);
              setError(null);
            }}
            onBlur={() => setChecked((current) => ({ ...current, model: true }))}
          />
        </Field>
        <Field
          label="Name"
          optional
          hint="How it’s shown in your accounts and model pickers. Defaults to Vertex AI."
          error={label.trim().length > 60 ? "Use a name of up to 60 characters." : undefined}
        >
          <TextInput
            value={label}
            placeholder="Vertex AI"
            maxLength={60}
            autoComplete="off"
            disabled={pending}
            onChange={(event) => setLabel(event.target.value)}
          />
        </Field>
      </FieldStack>
    </ModelsFormPage>
  );
}
