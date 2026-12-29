import type {
  AgentCall,
  AgentCallHostPhones,
  NativeAppAuthorizeInput,
  NativeAppRelay,
  NativeAppRelayInput,
  NativeAppRelayPoll,
  NativeAppToken,
  NativeAppTokenInput,
  NativePushDevice,
  OfficeWorkbook,
  OfficeWorkbookTicket,
  RegisterNativePushDeviceInput,
} from "../types";
import { ModelsApi } from "./models";

/** Sign-in, push notifications and calls for the native apps, and Office workbooks. @internal */
export class NativeAppsApi extends ModelsApi {
  /**
   * Approve a native app sign-in from the signed-in browser. Returns the app's
   * callback (`<scheme>://auth/callback?code=…&state=…`) to navigate to.
   */
  async authorizeNativeApp(input: NativeAppAuthorizeInput): Promise<{ redirectUrl: string }> {
    return await this.requestJson<{ redirectUrl: string }>(
      "POST",
      "/v1/native-app/authorize",
      input,
    );
  }

  /** Start a sign-in the person approves in their browser (see `NativeAppRelayInput`). */
  async createNativeAppRelay(input: NativeAppRelayInput): Promise<NativeAppRelay> {
    return await this.requestJson<NativeAppRelay>("POST", "/v1/native-app/relays", input);
  }

  /** Approve an app's relayed sign-in from the signed-in browser with the code the app shows. */
  async approveNativeAppRelay(input: { relayId: string; confirmationCode: string }): Promise<void> {
    await this.requestJson<unknown>("POST", "/v1/native-app/relays/approve", input);
  }

  /** Check a relayed sign-in with the app's PKCE verifier. */
  async pollNativeAppRelay(input: {
    relayId: string;
    codeVerifier: string;
  }): Promise<NativeAppRelayPoll> {
    return await this.requestJson<NativeAppRelayPoll>("POST", "/v1/native-app/relays/poll", input);
  }

  /** Exchange a native app sign-in code and its PKCE verifier for the app's credential. */
  async exchangeNativeAppCode(input: NativeAppTokenInput): Promise<NativeAppToken> {
    return await this.requestJson<NativeAppToken>("POST", "/v1/native-app/token", input);
  }

  /**
   * A ticket an Office add-in uses to connect the open workbook to this
   * workspace for the signed-in person (see `@opengeni/sdk/office`).
   */
  async createOfficeWorkbookTicket(workspaceId: string): Promise<OfficeWorkbookTicket> {
    return await this.requestJson<OfficeWorkbookTicket>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/office/workbook-tickets`,
      {},
    );
  }

  /** The caller's open workbooks in this workspace, newest first. */
  async listOfficeWorkbooks(workspaceId: string): Promise<OfficeWorkbook[]> {
    const { workbooks } = await this.requestJson<{
      workbooks: OfficeWorkbook[];
    }>("GET", `/v1/workspaces/${encodeURIComponent(workspaceId)}/office/workbooks`);
    return workbooks;
  }

  /** Revoke the native app credential this client signs in with. */
  async signOutNativeApp(): Promise<void> {
    await this.requestJson<unknown>("POST", "/v1/native-app/sign-out", {});
  }

  /** This app credential's push registration, or null when it gets no pushes. */
  async getNativePushDevice(): Promise<NativePushDevice | null> {
    const { device } = await this.requestJson<{
      device: NativePushDevice | null;
    }>("GET", "/v1/native-app/push-device");
    return device;
  }

  /** Register (or update) this device's push token and rules for this app credential. */
  async registerNativePushDevice(input: RegisterNativePushDeviceInput): Promise<NativePushDevice> {
    const { device } = await this.requestJson<{ device: NativePushDevice }>(
      "PUT",
      "/v1/native-app/push-device",
      input,
    );
    return device;
  }

  /** Stop pushes to this device for this app credential. */
  async unregisterNativePushDevice(): Promise<void> {
    await this.requestJson<unknown>("DELETE", "/v1/native-app/push-device");
  }

  /** An agent's call to the signed-in person, while it rings and after. */
  async getAgentCall(workspaceId: string, callId: string): Promise<AgentCall> {
    const { call } = await this.requestJson<{ call: AgentCall }>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/agent-calls/${encodeURIComponent(callId)}`,
    );
    return call;
  }

  /**
   * Take an agent's call. The first phone to answer wins; the call comes back
   * `answered` with `answeredHere: true`, then start the chat's voice call.
   * A call already taken, declined or rung out comes back in that state.
   */
  async answerAgentCall(
    workspaceId: string,
    callId: string,
    options: { device?: string } = {},
  ): Promise<AgentCall> {
    const { call } = await this.requestJson<{ call: AgentCall }>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/agent-calls/${encodeURIComponent(callId)}/answer`,
      options,
    );
    return call;
  }

  /** Decline an agent's call: it stops ringing everywhere and the agent is told. */
  async declineAgentCall(workspaceId: string, callId: string): Promise<AgentCall> {
    const { call } = await this.requestJson<{ call: AgentCall }>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/agent-calls/${encodeURIComponent(callId)}/decline`,
      {},
    );
    return call;
  }

  /**
   * The phones your product rings for this person's agent calls, as they last
   * stated through it; null when none. For products that ring their own app
   * from the `session.agentCall.ringing` webhook.
   */
  async getAgentCallHostPhones(workspaceId: string): Promise<AgentCallHostPhones | null> {
    const { hostPhones } = await this.requestJson<{ hostPhones: AgentCallHostPhones | null }>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/agent-call-phones`,
    );
    return hostPhones;
  }

  /**
   * State how many of this person's phones your product rings for agent calls
   * (the phones where they turned agent calls on in your app), so agents can
   * call them; `phones: 0` removes them. `teammates` lets agents working for
   * other members of a shared workspace ring them too. Applies across the
   * person's workspaces in this organization.
   */
  async setAgentCallHostPhones(
    workspaceId: string,
    input: { phones: number; teammates?: boolean },
  ): Promise<AgentCallHostPhones | null> {
    const { hostPhones } = await this.requestJson<{ hostPhones: AgentCallHostPhones | null }>(
      "PUT",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/agent-call-phones`,
      input,
    );
    return hostPhones;
  }
}
