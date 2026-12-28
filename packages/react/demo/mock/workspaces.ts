import type {
  AcknowledgeStreamResponse,
  AttachViewerResponse,
  BillingUsageResponse,
  Channel,
  CreateChannelRequest,
  CreateRigRequest,
  CreateWorkspaceRequest,
  FileAsset,
  FileDownloadUrlResponse,
  ProposeRigChangeRequest,
  ReorderChannelsRequest,
  Rig,
  RigChange,
  RigVersion,
  Session,
  SessionCapabilities,
  StreamSessionEventsOptions,
  UpdateChannelRequest,
  UpdateRigRequest,
  UpdateSessionChannelRequest,
  UpdateWorkspaceRequest,
  UploadFileInput,
  ViewerHeartbeatResponse,
  Workspace,
  WorkspaceControlEvent,
  WorkspaceInteractionRevisionEvent,
} from "@opengeni/sdk";
import { ACCOUNT_ID, WORKSPACE_ID, fabricateWorkspace } from "./fixtures";
import { DemoSessions } from "./sessions";

/** Projects, setups, workspaces, files and the live screen of a chat. @internal */
export class DemoWorkspaces extends DemoSessions {
  private channels: Channel[] = [];

  async listChannels(): Promise<Channel[]> {
    return [...this.channels];
  }

  async createChannel(_workspaceId: string, request: CreateChannelRequest): Promise<Channel> {
    const now = new Date().toISOString();
    const channel: Channel = {
      id: `channel-${this.channels.length + 1}`,
      accountId: ACCOUNT_ID,
      workspaceId: WORKSPACE_ID,
      name: request.name,
      description: request.description ?? null,
      pinned: false,
      sortOrder: this.channels.length,
      createdBy: "user:demo",
      createdAt: now,
      updatedAt: now,
    };
    this.channels.push(channel);
    return channel;
  }

  async updateChannel(
    _workspaceId: string,
    channelId: string,
    request: UpdateChannelRequest,
  ): Promise<Channel> {
    const channel = this.channels.find((row) => row.id === channelId);
    if (!channel) throw new Error(`unknown channel: ${channelId}`);
    if (request.name !== undefined) channel.name = request.name;
    if (request.description !== undefined) channel.description = request.description;
    if (request.pinned !== undefined) channel.pinned = request.pinned;
    channel.updatedAt = new Date().toISOString();
    return { ...channel };
  }

  async deleteChannel(_workspaceId: string, channelId: string): Promise<void> {
    this.channels = this.channels.filter((row) => row.id !== channelId);
  }

  async reorderChannels(_workspaceId: string, request: ReorderChannelsRequest): Promise<Channel[]> {
    const byId = new Map(this.channels.map((channel) => [channel.id, channel]));
    if (
      request.channelIds.length !== this.channels.length ||
      new Set(request.channelIds).size !== request.channelIds.length ||
      request.channelIds.some((channelId) => !byId.has(channelId))
    ) {
      throw new Error("project order changed");
    }
    this.channels = request.channelIds.map((channelId, sortOrder) => ({
      ...byId.get(channelId)!,
      sortOrder,
      updatedAt: new Date().toISOString(),
    }));
    return this.channels.map((channel) => ({ ...channel }));
  }

  async updateSessionChannel(
    workspaceId: string,
    sessionId: string,
    request: UpdateSessionChannelRequest,
  ): Promise<Session> {
    this.sessionChannelOverrides.set(sessionId, request.channelId);
    const session = await this.getSession(workspaceId, sessionId);
    return { ...session, channelId: request.channelId };
  }

  // Rigs — minimal in-memory demo store (real UI lands in M5).
  private rigs: Rig[] = [];
  private rigVersions: RigVersion[] = [];
  private rigChanges: RigChange[] = [];

  async listRigs(): Promise<Rig[]> {
    return [...this.rigs];
  }

  async createRig(_workspaceId: string, request: CreateRigRequest): Promise<Rig> {
    const now = new Date().toISOString();
    const rigId = `rig-${this.rigs.length + 1}`;
    const version: RigVersion = {
      id: `${rigId}-v1`,
      rigId,
      version: 1,
      image: request.image ?? null,
      setupScript: request.setupScript ?? null,
      checks: request.checks ?? [],
      credentialHooks: request.credentialHooks ?? [],
      changelog: "Initial version",
      providerImages: {},
      createdBy: "user:demo",
      active: true,
      createdAt: now,
    };
    const rig: Rig = {
      id: rigId,
      accountId: ACCOUNT_ID,
      workspaceId: WORKSPACE_ID,
      scope: "workspace",
      generation: 1,
      status: "active",
      name: request.name,
      description: request.description ?? null,
      createdBy: "user:demo",
      activeVersion: version,
      versionCount: 1,
      createdAt: now,
      updatedAt: now,
    };
    this.rigs.push(rig);
    this.rigVersions.push(version);
    return rig;
  }

  async getRig(_workspaceId: string, rigId: string): Promise<Rig> {
    const rig = this.rigs.find((candidate) => candidate.id === rigId);
    if (!rig) {
      throw new Error(`rig not found: ${rigId}`);
    }
    return rig;
  }

  async updateRig(_workspaceId: string, rigId: string, request: UpdateRigRequest): Promise<Rig> {
    const rig = await this.getRig(_workspaceId, rigId);
    if (request.name !== undefined) {
      rig.name = request.name;
    }
    if (request.description !== undefined) {
      rig.description = request.description;
    }
    rig.updatedAt = new Date().toISOString();
    return rig;
  }

  async deleteRig(_workspaceId: string, rigId: string): Promise<void> {
    this.rigs = this.rigs.filter((candidate) => candidate.id !== rigId);
    this.rigVersions = this.rigVersions.filter((candidate) => candidate.rigId !== rigId);
    this.rigChanges = this.rigChanges.filter((candidate) => candidate.rigId !== rigId);
  }

  async listRigVersions(_workspaceId: string, rigId: string): Promise<RigVersion[]> {
    return this.rigVersions
      .filter((candidate) => candidate.rigId === rigId)
      .sort((a, b) => b.version - a.version);
  }

  async activateRigVersion(
    _workspaceId: string,
    rigId: string,
    versionId: string,
  ): Promise<RigVersion> {
    let activated: RigVersion | undefined;
    for (const version of this.rigVersions) {
      if (version.rigId === rigId) {
        version.active = version.id === versionId;
        if (version.active) {
          activated = version;
        }
      }
    }
    if (!activated) {
      throw new Error(`rig version not found: ${versionId}`);
    }
    const rig = this.rigs.find((candidate) => candidate.id === rigId);
    if (rig) {
      rig.activeVersion = activated;
      rig.updatedAt = new Date().toISOString();
    }
    return activated;
  }

  async listRigChanges(_workspaceId: string, rigId: string): Promise<RigChange[]> {
    return this.rigChanges.filter((candidate) => candidate.rigId === rigId);
  }

  async proposeRigChange(
    _workspaceId: string,
    rigId: string,
    request: ProposeRigChangeRequest,
  ): Promise<RigChange> {
    const rig = await this.getRig(_workspaceId, rigId);
    const now = new Date().toISOString();
    const change: RigChange = {
      id: `${rigId}-change-${this.rigChanges.length + 1}`,
      rigId,
      baseVersionId: rig.activeVersion?.id ?? null,
      kind: request.kind,
      payload: request.payload as Record<string, unknown>,
      status: "proposed",
      proposedBy: "user:demo",
      verification: null,
      resultVersionId: null,
      createdAt: now,
      updatedAt: now,
    };
    this.rigChanges.push(change);
    return change;
  }

  async getRigChange(_workspaceId: string, rigId: string, changeId: string): Promise<RigChange> {
    const change = this.rigChanges.find(
      (candidate) => candidate.id === changeId && candidate.rigId === rigId,
    );
    if (!change) {
      throw new Error(`rig change not found: ${changeId}`);
    }
    return change;
  }

  async verifyRigChange(_workspaceId: string, rigId: string, changeId: string): Promise<RigChange> {
    const change = await this.getRigChange(_workspaceId, rigId, changeId);
    change.status = "verifying";
    change.updatedAt = new Date().toISOString();
    return change;
  }

  async promoteRigChange(
    _workspaceId: string,
    rigId: string,
    changeId: string,
  ): Promise<RigVersion> {
    const change = await this.getRigChange(_workspaceId, rigId, changeId);
    const rig = this.rigs.find((candidate) => candidate.id === rigId);
    const base = rig?.activeVersion ?? null;
    const now = new Date().toISOString();
    const version: RigVersion = {
      id: `${rigId}-v${this.rigVersions.filter((candidate) => candidate.rigId === rigId).length + 1}`,
      rigId,
      version: (base?.version ?? 0) + 1,
      image: base?.image ?? null,
      setupScript: base?.setupScript ?? null,
      checks: base?.checks ?? [],
      credentialHooks: base?.credentialHooks ?? [],
      changelog: "Promoted from a verified change",
      providerImages: {},
      createdBy: "user:demo",
      active: true,
      createdAt: now,
    };
    this.rigVersions = this.rigVersions.map((candidate) =>
      candidate.rigId === rigId ? { ...candidate, active: false } : candidate,
    );
    this.rigVersions.push(version);
    if (rig) {
      rig.activeVersion = version;
      rig.versionCount += 1;
      rig.updatedAt = now;
    }
    change.status = "merged";
    change.resultVersionId = version.id;
    change.updatedAt = now;
    return version;
  }

  async verifyRig(
    _workspaceId: string,
    rigId: string,
  ): Promise<{ ok: boolean; versionId: string }> {
    const rig = await this.getRig(_workspaceId, rigId);
    return { ok: true, versionId: rig.activeVersion?.id ?? "" };
  }

  private workspaces: Workspace[] = [fabricateWorkspace("Acme Platform")];

  async listWorkspaces(): Promise<Workspace[]> {
    return [...this.workspaces];
  }

  async getWorkspace(_workspaceId: string): Promise<Workspace> {
    const workspace = this.workspaces[0];
    if (!workspace) throw new Error("workspace not found");
    return { ...workspace };
  }

  async listWorkspaceControlEvents() {
    return [];
  }

  async listWorkspaceControlEventPage() {
    return { events: [], bytes: 2, truncated: false, nextAfter: null };
  }

  async *streamWorkspaceControlEvents(
    _workspaceId: string,
    options: StreamSessionEventsOptions = {},
  ): AsyncGenerator<WorkspaceControlEvent, void, void> {
    yield* [] as WorkspaceControlEvent[];
    options.onStateChange?.("live");
    await new Promise<void>((resolve) => {
      if (options.signal?.aborted) return resolve();
      options.signal?.addEventListener("abort", () => resolve(), {
        once: true,
      });
    });
  }

  async *streamWorkspaceInteractionRevisions(
    _workspaceId: string,
    options: StreamSessionEventsOptions = {},
  ): AsyncGenerator<WorkspaceInteractionRevisionEvent, void, void> {
    yield* [] as WorkspaceInteractionRevisionEvent[];
    options.onStateChange?.("live");
    await new Promise<void>((resolve) => {
      if (options.signal?.aborted) return resolve();
      options.signal?.addEventListener("abort", () => resolve(), {
        once: true,
      });
    });
  }

  async createWorkspace(request: CreateWorkspaceRequest): Promise<Workspace> {
    const workspace = fabricateWorkspace(request.name);
    this.workspaces.push(workspace);
    return { ...workspace };
  }

  async updateWorkspace(workspaceId: string, request: UpdateWorkspaceRequest): Promise<Workspace> {
    const workspace = this.workspaces.find((candidate) => candidate.id === workspaceId);
    if (!workspace) {
      throw new Error("workspace not found");
    }
    if (request.name !== undefined) {
      workspace.name = request.name;
    }
    return { ...workspace };
  }

  async getBillingUsage(): Promise<BillingUsageResponse> {
    return {
      balance: {
        accountId: ACCOUNT_ID,
        balanceMicros: 42_500_000,
        currency: "usd",
        updatedAt: new Date().toISOString(),
      },
      usage: [],
    };
  }

  async uploadFile(workspaceId: string, input: UploadFileInput): Promise<FileAsset> {
    const data = input.data;
    const sizeBytes =
      data instanceof Blob
        ? data.size
        : typeof data === "string"
          ? new TextEncoder().encode(data).byteLength
          : data instanceof Uint8Array || data instanceof ArrayBuffer
            ? data.byteLength
            : data.sizeBytes;
    return this.fileAsset(workspaceId, {
      filename: input.filename,
      contentType: input.contentType,
      sizeBytes,
    });
  }

  async getFile(workspaceId: string, fileId: string): Promise<FileAsset> {
    return this.fileAsset(workspaceId, { id: fileId });
  }

  async createFileDownloadUrl(
    _workspaceId: string,
    fileId: string,
  ): Promise<FileDownloadUrlResponse> {
    return {
      url: `https://example.invalid/files/${fileId}`,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    };
  }

  async getStreamCapabilities(
    _workspaceId: string,
    sessionId: string,
  ): Promise<SessionCapabilities> {
    // A full-surface advertisement so the headless harness lights up all three
    // dock tabs: a lazy FileSystem, a Git repo, an interactive PTY, and a
    // warm desktop stream (vnc-ws) in interactive mode.
    return {
      sessionId,
      backend: "modal",
      os: "linux",
      liveness: "warm",
      leaseEpoch: 1,
      workspaceGeneration: null,
      archiveGeneration: null,
      archiveComplete: false,
      viewerHeartbeatIntervalMs: 30_000,
      FileSystem: {
        available: true,
        readOnly: false,
        root: "/workspace",
        pathSep: "/",
        treeMode: "lazy",
        reason: null,
      },
      Terminal: {
        transport: "pty-ws",
        ptyCapable: true,
        shell: "/bin/bash",
        url: null,
        token: null,
        expiresAt: null,
        reason: null,
      },
      Git: { available: true, repos: ["."], reason: null },
      DesktopStream: {
        transport: "vnc-ws",
        client: "novnc",
        mode: "interactive",
        url: "wss://desktop.invalid/vnc",
        token: null,
        expiresAt: null,
        resolution: [1024, 768],
        unredacted: true,
        requiresAcknowledgment: false,
        acknowledged: true,
        shared: false,
        sharedSessionIds: [],
        reason: null,
      },
      Recording: {
        available: false,
        modes: [],
        codecs: [],
        reason: "tier_headless",
      },
      ComputerUse: {
        available: false,
        readOnly: true,
        reason: "tier_headless",
      },
      negotiatedAt: new Date().toISOString(),
    };
  }

  async acknowledgeStream(): Promise<AcknowledgeStreamResponse> {
    return { acknowledged: true, acknowledgedShared: true };
  }

  async attachViewer(): Promise<AttachViewerResponse> {
    return {
      viewerId: "00000000-0000-4000-8000-000000000001",
      sandboxGroupId: "00000000-0000-4000-8000-0000000000aa",
      liveness: "cold",
      leaseEpoch: 0,
      workspaceGeneration: null,
      archiveGeneration: null,
      archiveComplete: false,
      viewerHeartbeatIntervalMs: 30_000,
      dataPlaneUrl: null,
      streamToken: null,
      streamExpiresAt: null,
      resolution: null,
      transport: null,
      client: null,
      terminalUrl: null,
      terminalToken: null,
      terminalExpiresAt: null,
      terminalTransport: null,
    };
  }

  async heartbeatViewer(): Promise<ViewerHeartbeatResponse> {
    return { alive: true };
  }

  async detachViewer(): Promise<void> {
    // no-op in the demo
  }

  private fileAsset(workspaceId: string, overrides: Partial<FileAsset>): FileAsset {
    const now = new Date().toISOString();
    return {
      id: overrides.id ?? `file-${Date.now()}`,
      workspaceId,
      status: "ready",
      filename: overrides.filename ?? "file",
      safeFilename: overrides.filename ?? "file",
      contentType: overrides.contentType ?? "application/octet-stream",
      sizeBytes: overrides.sizeBytes ?? 0,
      sha256: null,
      bucket: "mock",
      objectKey: `mock/${overrides.id ?? "file"}`,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    };
  }
}
