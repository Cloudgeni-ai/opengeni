/**
 * The canonical cross-stack test corpus (TypeScript side).
 *
 * These builders produce the EXACT same logical messages as the Rust corpus
 * (`agent/crates/opengeni-agent-proto/src/corpus.rs`). The round-trip test
 * encodes them in one language and decodes in the other, proving the two
 * generated stacks agree on the wire (the M0 "never drift" guarantee).
 *
 * Keep these in lock-step with the Rust corpus.
 */

import { Arch, ControlRequest, ControlResponse, FsEntryKind, Hello, Os } from "../src/index";

const textEncoder = new TextEncoder();

/** Bytes from an ASCII string literal (mirrors the Rust `b"..."` fixtures). */
function bytes(s: string): Uint8Array {
  return textEncoder.encode(s);
}

/**
 * A map-free `ControlResponse` carrying a directory listing (strings, an enum,
 * and 64/32-bit integers) — used for the strict byte-equality cross-stack check.
 */
export function canonicalControlResponse(): ControlResponse {
  return {
    requestId: "req-0001",
    error: undefined,
    result: {
      $case: "fsList",
      fsList: {
        entries: [
          {
            name: "lib.rs",
            path: "src/lib.rs",
            kind: FsEntryKind.FS_ENTRY_KIND_FILE,
            size: "4096",
            modifiedMs: "1767225600000",
            mode: 0o644,
          },
          {
            name: "docs",
            path: "docs",
            kind: FsEntryKind.FS_ENTRY_KIND_DIRECTORY,
            size: "0",
            modifiedMs: "1767225660000",
            mode: 0o755,
          },
        ],
      },
    },
  };
}

/**
 * A richer `ControlRequest` exercising strings, a u32, an enum, repeated strings,
 * bytes, and a single-entry map through replayable `OpStart` exec.
 */
export function canonicalControlRequest(): ControlRequest {
  return {
    requestId: "req-0002",
    epoch: 7,
    resourcePolicy: undefined,
    op: {
      $case: "opStart",
      opStart: {
        op: {
          $case: "exec",
          exec: {
            command: ["echo", "hello"],
            shell: false,
            cwd: "/home/user/repo",
            env: { OPENGENI_AGENT: "1" },
            stdin: bytes("piped-input"),
            timeoutMs: 5000,
            runAs: "",
            githubGateway: undefined,
          },
        },
        windowBytes: "65536",
        deadlineMs: "1800000000000",
        originId: "session-abc",
        connectionGeneration: "0",
      },
    },
  };
}

/**
 * A `Hello` exercising enums, a nested `Capabilities` + `Display`, and strings —
 * the connect handshake. Map-free, so also byte-equality-checkable.
 */
export function canonicalHello(): Hello {
  return {
    agentId: "agent-abc",
    workspaceId: "ws-xyz",
    agentVersion: "0.1.0",
    os: Os.OS_LINUX,
    arch: Arch.ARCH_X86_64,
    machineName: "buildbox",
    workspaceRoot: "/home/user",
    capabilities: {
      exec: true,
      filesystem: true,
      git: true,
      pty: true,
      desktop: false,
      consentedWholeMachine: true,
      consentedScreenControl: false,
      display: {
        id: ":99",
        width: 1920,
        height: 1080,
        virtual: true,
      },
      // Lock-step with the Rust corpus: exercises the desktopUnavailableReason field
      // (desktop:false + display present + reason = the capture-blocked case).
      desktopUnavailableReason: "screen recording not granted",
      // Left at the proto3 default (false) so the encoded bytes are unchanged and
      // the existing cross-stack fixtures stay valid (mirrors the Rust corpus).
      opStream: false,
      browserBridge: false,
      operationResourcePolicy: false,
      operationCpuQuota: false,
      transactionalFsWrite: false,
      transactionalFsWriteMachine: false,
      credentialRenew: false,
      macPermissions: undefined,
      browserControlHttp: false,
      runAs: false,
      opRelease: false,
      fileFetch: false,
      fileSend: false,
      githubGatewayProxy: false,
    },
    updateChannel: "stable",
    resumeToken: "resume-token-1",
    binarySha256: "",
    completedUpdateOperationId: "",
    completedUpdateTargetVersion: "",
    completedUpdateBinarySha256: "",
  };
}
