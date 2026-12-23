/* ----------------------------------------------------------------------------
   Scripted mock Opengeni client for the harness.

   Implements the `SessionClientLike` surface the hooks use, backed by an
   in-memory event bus, so the real hooks + components run against a
   realistic manager ops-channel narrative (streaming deltas, tool calls,
   worker spawns) without a server. Swap in the real `OpenGeniClient` and
   everything renders identically.
   -------------------------------------------------------------------------- */
import type { SessionClientLike } from "@opengeni/react";
import type { MachinesResponse } from "@opengeni/react/machines";
import type {
  FsDeleteResponse,
  FsListBatchResponse,
  FsListResponse,
  FsMkdirResponse,
  FsMoveResponse,
  FsReadResponse,
  FsTreeNode,
  FsWriteResponse,
  GetWorkspaceCaptureFileResponse,
  GetWorkspaceCaptureResponse,
  GitDiffResponse,
  GitReadBatchResponse,
  GitStatusResponse,
  PtyOpenResponse,
  TerminalExecResponse,
} from "@opengeni/sdk";
import { DemoComputers } from "./mock/computers";

export {
  MANAGER_SESSION_ID,
  DEMO_HUMAN_INPUT_REQUEST_ID,
  DEMO_BROWSER_SESSION_ID,
  DEMO_BROWSER_TARGET_ID,
  DEMO_BROWSER_DOWNLOAD_ID,
  DEMO_BROWSER_IDENTITY_ID,
  DEMO_COMPUTER_SESSION_ID,
  DEMO_COMPUTER_WINDOW_ID,
  DEMO_COMPUTER_SCREEN_ID,
} from "./mock/fixtures";

export class MockOpenGeniClient extends DemoComputers implements SessionClientLike {
  async fsList(
    _workspaceId: string,
    _sessionId: string,
    request?: { path?: string },
  ): Promise<FsListResponse> {
    const dir = (name: string, path: string, children?: FsTreeNode[]): FsTreeNode => ({
      name,
      path,
      type: "dir",
      sizeBytes: null,
      mtimeMs: null,
      mode: null,
      truncated: false,
      ...(children ? { children } : {}),
    });
    const file = (name: string, path: string, sizeBytes = 512): FsTreeNode => ({
      name,
      path,
      type: "file",
      sizeBytes,
      mtimeMs: Date.now(),
      mode: 0o644,
      truncated: false,
    });
    const path = request?.path ?? "";
    // Root level (depth 1) — dirs come back without children (lazy expand).
    if (path === "") {
      return {
        root: dir("", "", [
          dir("src", "src"),
          dir("infra", "infra"),
          file("package.json", "package.json", 842),
          file("README.md", "README.md", 1280),
        ]),
        revision: 1,
        truncated: false,
      };
    }
    if (path === "src") {
      return {
        root: dir("src", "src", [
          file("index.ts", "src/index.ts", 2048),
          file("server.ts", "src/server.ts", 3120),
          file("config.ts", "src/config.ts", 640),
        ]),
        revision: 1,
        truncated: false,
      };
    }
    if (path === "infra") {
      return {
        root: dir("infra", "infra", [
          file("main.tf", "infra/main.tf", 1860),
          file("variables.tf", "infra/variables.tf", 420),
        ]),
        revision: 1,
        truncated: false,
      };
    }
    return { root: dir(path, path, []), revision: 1, truncated: false };
  }

  async fsListBatch(
    workspaceId: string,
    sessionId: string,
    request: { requests: Array<{ path?: string }> },
  ): Promise<FsListBatchResponse> {
    return {
      results: await Promise.all(
        request.requests.map(async (item) => await this.fsList(workspaceId, sessionId, item)),
      ),
    };
  }

  async fsRead(
    _workspaceId: string,
    _sessionId: string,
    request: { path: string },
  ): Promise<FsReadResponse> {
    const content = `// ${request.path}\nexport const ok = true;\n`;
    return {
      path: request.path,
      encoding: "utf8",
      content,
      sizeBytes: content.length,
      truncated: false,
      isBinary: false,
      revision: 1,
    };
  }

  async fsWrite(
    _workspaceId: string,
    _sessionId: string,
    request: { path: string; content: string },
  ): Promise<FsWriteResponse> {
    return {
      path: request.path,
      sizeBytes: request.content.length,
      revision: 1,
    };
  }

  async fsDelete(
    _workspaceId: string,
    _sessionId: string,
    _request: { path: string },
  ): Promise<FsDeleteResponse> {
    return { revision: 1 };
  }

  async fsMove(
    _workspaceId: string,
    _sessionId: string,
    request: { path: string; newPath: string },
  ): Promise<FsMoveResponse> {
    return { path: request.path, newPath: request.newPath, revision: 1 };
  }

  async fsMkdir(
    _workspaceId: string,
    _sessionId: string,
    request: { path: string },
  ): Promise<FsMkdirResponse> {
    return { path: request.path, revision: 1 };
  }

  async gitStatus(): Promise<GitStatusResponse> {
    return {
      isRepo: true,
      head: "feat/sandbox-dock",
      detached: false,
      upstream: "origin/feat/sandbox-dock",
      ahead: 2,
      behind: 1,
      files: [
        {
          path: "src/server.ts",
          oldPath: null,
          index: null,
          worktree: "modified",
          isConflicted: false,
        },
        {
          path: "infra/main.tf",
          oldPath: null,
          index: null,
          worktree: "modified",
          isConflicted: false,
        },
        {
          path: "src/config.ts",
          oldPath: null,
          index: null,
          worktree: "added",
          isConflicted: false,
        },
      ],
      revision: 1,
    };
  }

  async gitDiff(
    _workspaceId: string,
    _sessionId: string,
    request?: { staged?: boolean },
  ): Promise<GitDiffResponse> {
    if (request?.staged) {
      return { files: [], revision: 1 };
    }
    return {
      files: [
        {
          path: "src/server.ts",
          oldPath: null,
          status: "modified",
          isBinary: false,
          isImage: false,
          additions: 3,
          deletions: 1,
          truncated: false,
          hunks: [
            {
              oldStart: 12,
              oldLines: 4,
              newStart: 12,
              newLines: 6,
              header: "@@ -12,4 +12,6 @@ export function createServer() {",
              lines: [
                {
                  type: "context",
                  oldNo: 12,
                  newNo: 12,
                  text: "  const app = express();",
                },
                {
                  type: "del",
                  oldNo: 13,
                  newNo: null,
                  text: "  app.use(cors());",
                },
                {
                  type: "add",
                  oldNo: null,
                  newNo: 13,
                  text: "  app.use(cors({ origin: ALLOWED_ORIGINS }));",
                },
                {
                  type: "add",
                  oldNo: null,
                  newNo: 14,
                  text: "  app.use(helmet());",
                },
                {
                  type: "add",
                  oldNo: null,
                  newNo: 15,
                  text: "  app.use(rateLimit());",
                },
                {
                  type: "context",
                  oldNo: 14,
                  newNo: 16,
                  text: "  return app;",
                },
              ],
            },
          ],
        },
        {
          path: "infra/main.tf",
          oldPath: null,
          status: "modified",
          isBinary: false,
          isImage: false,
          additions: 2,
          deletions: 0,
          truncated: false,
          hunks: [
            {
              oldStart: 4,
              oldLines: 2,
              newStart: 4,
              newLines: 4,
              header: '@@ -4,2 +4,4 @@ resource "aws_instance" "api" {',
              lines: [
                {
                  type: "context",
                  oldNo: 4,
                  newNo: 4,
                  text: '  instance_type = "t3.small"',
                },
                {
                  type: "add",
                  oldNo: null,
                  newNo: 5,
                  text: "  monitoring    = true",
                },
                {
                  type: "add",
                  oldNo: null,
                  newNo: 6,
                  text: "  ebs_optimized = true",
                },
                {
                  type: "context",
                  oldNo: 5,
                  newNo: 7,
                  text: "  tags = local.tags",
                },
              ],
            },
          ],
        },
        {
          path: "src/config.ts",
          oldPath: null,
          status: "added",
          isBinary: false,
          isImage: false,
          additions: 3,
          deletions: 0,
          truncated: false,
          hunks: [
            {
              oldStart: 0,
              oldLines: 0,
              newStart: 1,
              newLines: 3,
              header: "@@ -0,0 +1,3 @@",
              lines: [
                {
                  type: "add",
                  oldNo: null,
                  newNo: 1,
                  text: "export const ALLOWED_ORIGINS = [",
                },
                {
                  type: "add",
                  oldNo: null,
                  newNo: 2,
                  text: '  "https://app.acme.dev",',
                },
                { type: "add", oldNo: null, newNo: 3, text: "];" },
              ],
            },
          ],
        },
      ],
      revision: 1,
    };
  }

  async gitReadBatch(
    workspaceId: string,
    sessionId: string,
    request: {
      requests: Array<{
        status: { path?: string };
        diff?: { staged?: boolean };
      }>;
    },
  ): Promise<GitReadBatchResponse> {
    return {
      results: await Promise.all(
        request.requests.map(async (item) => ({
          status: await this.gitStatus(),
          ...(item.diff ? { diff: await this.gitDiff(workspaceId, sessionId, item.diff) } : {}),
        })),
      ),
    };
  }

  // The demo mock serves a live warm workspace (fsList/gitDiff above), so there
  // is no cold capture to read — the workbench falls back to the live path. M3/M4
  // add a fixture-capture mock for the cold-paint demo state.
  async getWorkspaceCapture(): Promise<GetWorkspaceCaptureResponse> {
    return { available: false };
  }

  async getWorkspaceCaptureFile(
    _workspaceId: string,
    _sessionId: string,
    _path: string,
  ): Promise<GetWorkspaceCaptureFileResponse> {
    throw new Error("no capture in the demo mock");
  }

  // The machine fleet backing the dock-header chip: one live session-group box.
  async listMachines(): Promise<MachinesResponse> {
    return {
      activeSandboxId: "demo-sandbox",
      activeEpoch: 1,
      machines: [
        {
          sandboxId: "demo-sandbox",
          enrollmentId: null,
          scope: "workspace",
          generation: 1,
          name: "Cloud sandbox",
          kind: "modal",
          state: "online",
          workspaceGeneration: null,
          archiveGeneration: null,
          archiveComplete: false,
          active: true,
          isSessionGroup: true,
          os: "linux",
          arch: "x86_64",
          hasDisplay: true,
          allowScreenControl: false,
          sharedSessionCount: 1,
          lastSeenAt: new Date().toISOString(),
          connectionAuthority: {
            state: "not_applicable",
            generation: 0,
            supersededCount: 0,
            leaseExpiresAt: null,
            duplicateRunnerDeniedCount: 0,
            duplicateRunnerDeniedAt: null,
          },
          operationPolicy: null,
          runtime: null,
          metrics: null,
        },
      ],
    };
  }

  async terminalExec(): Promise<TerminalExecResponse> {
    return {
      stdout: "",
      stderr: "",
      exitCode: 0,
      running: false,
      wallTimeSeconds: 0,
    };
  }

  async terminalPtyOpen(): Promise<PtyOpenResponse> {
    return {
      ptyId: "00000000-0000-4000-8000-0000000000bb",
      streamVia: "sse-events",
      supportsInput: true,
    };
  }

  async terminalPtyWrite(): Promise<void> {
    // no-op
  }

  async terminalPtyResize(): Promise<void> {
    // no-op
  }

  async terminalPtyClose(): Promise<void> {
    // no-op
  }
}
