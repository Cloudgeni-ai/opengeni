import type {
  AccountDeletionPreview,
  AiProcessingConsentResponse,
  AppearanceResponse,
  GrantAiProcessingConsentRequest,
  KeyboardShortcutsResponse,
  StartAccountDeletionRequest,
  StartAccountDeletionResponse,
  UpdateAppearanceRequest,
  UpdateKeyboardShortcutsRequest,
} from "@opengeni/contracts";
import { OpenGeniApiContractMismatchError } from "../errors";
import type { CreateFeedbackRequest, Feedback, FeedbackSubmissionResponse } from "../feedback";
import {
  type ClientConfig,
  type ModelPickerPreferences,
  OPENGENI_API_CONTRACT_REVISION,
  type UpdateModelPickerPreferencesRequest,
} from "../types";
import { AccessApi } from "./access";
import type { OpenGeniRequestOptions } from "./options";

/** The signed-in person's account: consent, appearance, shortcuts, feedback, deletion and client configuration. @internal */
export class AccountApi extends AccessApi {
  getAiProcessingConsent(): Promise<AiProcessingConsentResponse> {
    return this.requestJson("GET", "/v1/me/ai-processing-consent");
  }

  grantAiProcessingConsent(
    request: GrantAiProcessingConsentRequest,
  ): Promise<AiProcessingConsentResponse> {
    return this.requestJson("POST", "/v1/me/ai-processing-consent", request);
  }

  withdrawAiProcessingConsent(): Promise<AiProcessingConsentResponse> {
    return this.requestJson("DELETE", "/v1/me/ai-processing-consent");
  }

  /** The signed-in person's own appearance, the same on every device. */
  getAppearance(): Promise<AppearanceResponse> {
    return this.requestJson("GET", "/v1/me/appearance");
  }

  updateAppearance(request: UpdateAppearanceRequest): Promise<AppearanceResponse> {
    return this.requestJson("PUT", "/v1/me/appearance", request);
  }

  /** The keyboard shortcuts the signed-in person changed, the same on every device. */
  getKeyboardShortcuts(): Promise<KeyboardShortcutsResponse> {
    return this.requestJson("GET", "/v1/me/keyboard-shortcuts");
  }

  /** Replaces the changes for one platform and leaves the other's as they are. */
  updateKeyboardShortcuts(
    request: UpdateKeyboardShortcutsRequest,
  ): Promise<KeyboardShortcutsResponse> {
    return this.requestJson("PUT", "/v1/me/keyboard-shortcuts", request);
  }

  /**
   * The signed-in person's own model picker choice, the same in every
   * organization; null follows their organization's default. Workspace model
   * catalogs report the result as `newestModelVersionsOnly`.
   */
  getModelPickerPreferences(): Promise<ModelPickerPreferences> {
    return this.requestJson("GET", "/v1/me/model-picker");
  }

  /** Saves the person's own choice; null follows their organization's default again. */
  updateModelPickerPreferences(
    request: UpdateModelPickerPreferencesRequest,
  ): Promise<ModelPickerPreferences> {
    return this.requestJson("PUT", "/v1/me/model-picker", request);
  }

  /** Preview deletion for the signed-in person. API keys cannot call this. */
  async getAccountDeletion(options?: OpenGeniRequestOptions): Promise<AccountDeletionPreview> {
    return this.requestJson("GET", "/v1/me/account-deletion", undefined, {}, options);
  }

  /** Request erasure and immediately revoke the signed-in person's sessions. */
  async requestAccountDeletion(
    request: StartAccountDeletionRequest,
  ): Promise<StartAccountDeletionResponse> {
    return this.requestJson("POST", "/v1/me/account-deletion", request);
  }

  /** Submit general feedback or a session/turn rating. Retain the key when retrying. */
  async createFeedback(
    workspaceId: string,
    request: CreateFeedbackRequest,
  ): Promise<FeedbackSubmissionResponse> {
    return this.requestJson("POST", `/v1/workspaces/${workspaceId}/feedback`, request);
  }

  /** Only this principal's submissions. No session filter means general feedback only. */
  async listOwnFeedback(
    workspaceId: string,
    options: {
      sessionId?: string;
      limit?: number;
      includeTurns?: boolean;
    } = {},
  ): Promise<{ feedback: Feedback[] }> {
    const query = new URLSearchParams();
    if (options.sessionId) query.set("sessionId", options.sessionId);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.includeTurns !== undefined) query.set("includeTurns", String(options.includeTurns));
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/feedback${query.size ? `?${query}` : ""}`,
    );
  }

  /**
   * The deployment's public client bootstrap config: the host-exposed models
   * (provider-grouped in `models`, flat in `allowedModels` for back-compat),
   * reasoning efforts, MCP servers, file-upload limits, and how the client is
   * expected to authenticate. Drives a composer's model picker without prior
   * knowledge of the host setup; safe to call before any auth is established.
   * Authenticated calls resolve the caller's default workspace, or the exact
   * `workspaceId` option, using the same selection rules as fresh session create.
   */
  async getClientConfig(
    options: OpenGeniRequestOptions & { workspaceId?: string } = {},
  ): Promise<ClientConfig> {
    const config = await this.requestJson<ClientConfig>(
      "GET",
      "/v1/config/client",
      undefined,
      options.workspaceId === undefined ? {} : { workspaceId: options.workspaceId },
      options,
    );
    if (this.apiContractStrict && config.apiContractRevision !== OPENGENI_API_CONTRACT_REVISION) {
      throw new OpenGeniApiContractMismatchError(
        OPENGENI_API_CONTRACT_REVISION,
        String(config.apiContractRevision || "(missing)"),
      );
    }
    return config;
  }
}
