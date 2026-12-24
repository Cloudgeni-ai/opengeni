import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { ORCHESTRATOR_STEP_POLICIES, ORCHESTRATOR_WORKFLOWS } from "@opengeni/core";
import { WORKFLOW_ACTIVITY_OPTIONS } from "@opengeni/core/workflow-activity-options";

// The Postgres engine runs ports of the background Temporal workflows as job
// steps (apps/worker/src/orchestrator/jobs/definitions.ts). Their activity
// options have one definition both engines read (WORKFLOW_ACTIVITY_OPTIONS);
// a change to a workflow's steps must reach its port too: these pins fail
// until someone has done that and updated them.

const workflowsDir = new URL("../src/workflows/", import.meta.url);
const source = (file: string) => readFileSync(new URL(file, workflowsDir), "utf8");
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** The workflow file defining each ported workflow type. */
function portedWorkflowFiles(): Map<string, string[]> {
  const files = new Map<string, string[]>();
  const sources = readdirSync(workflowsDir).map((file) => [file, source(file)] as const);
  for (const workflowType of Object.keys(ORCHESTRATOR_WORKFLOWS)) {
    const found = sources.find(([, text]) =>
      text.includes(`export async function ${workflowType}(`),
    );
    if (!found) throw new Error(`no workflow file exports ${workflowType}`);
    files.set(found[0], [...(files.get(found[0]) ?? []), workflowType]);
  }
  return files;
}

/** proxyActivities calls of a file: the declaration name and the options argument. */
function activityProxies(text: string): { name: string; options: string }[] {
  const proxies: { name: string; options: string }[] = [];
  const pattern = /(?:const (\w+) =|function (\w+)\([^)]*\)\s*\{\s*return)\s*proxyActivities</g;
  for (const match of text.matchAll(pattern)) {
    const open = text.indexOf(">(", match.index) + 1;
    let depth = 0;
    let end = open;
    for (; end < text.length; end++) {
      if (text[end] === "(") depth++;
      if (text[end] === ")" && --depth === 0) break;
    }
    proxies.push({ name: match[1] ?? match[2] ?? "", options: text.slice(open, end + 1) });
  }
  return proxies;
}

/** Session workflow proxies in workflows/activities.ts (pinned by the session workflow pin). */
const SESSION_PROXIES = new Set([
  "activity",
  "sessionPeekActivity",
  "goalActivity",
  "turnActivityForTaskQueue",
]);

const PINS: Record<string, string> = {
  "account-deletion.ts": "f4739842767faa702f7718d6e69b6de67d2fb2de90db3ad4a2420c74f8c703af",
  "background-command-credentials.ts":
    "57b91260cb3ba0fd50d65b5e66b9dd6f673e1008c18be0cdb4865d97c76967f3",
  "browser-deadline-checkpoint.ts":
    "e34ddfb063649ad1fbe3b8e742dfdf98880fef6a24fb566a163988a5ab17ed22",
  "document-index.ts": "40b688b029c59b5063169a330ad7c29a56ad2c69d08adc2832b3f55596470aeb",
  "file-upload-reaper.ts": "c198baabb00555359a6d5f0517a8c346b4dda679b859463a14548eda31ab3829",
  "knowledge-file-read.ts": "03264a73449e8478b30291214f7711d2b3236586d0c559c040a64718b97ecdbd",
  "knowledge-indexing.ts": "c4492d5d9f96c573ce501e881801b573ea52c532fe3927c6b12667a0967283da",
  "org-agent-publish-move.ts": "88e8f13897a24825733b91ae2c1aeb1342cad33e04d39921299264e23ac18c52",
  "recordings.ts": "5f65ba49245ee508d16ab5440034ffd2061bc8d4ef6d47adee2f09175bb349a1",
  "rig-verification.ts": "f95eca4cb0749bed2073e8318e8e5dddca2c96676b0ddb8e796eba6f4fef7157",
  "sandbox-reaper.ts": "762431005f7ea46f68c576cbfc45bcaa29058071f08be987fa339e7fe73cb1d7",
  "scheduled-tasks.ts": "184e536994b71d5ce374d7b21abd67b093337159aa6b06ac07551c416af4ccae",
  "session-archive-request.ts": "e82b9291e6239cbed58b731c3f80fdde42510a81640d2a43421b9b8193618fc3",
  "session-storage.ts": "c23b735d559717212833a35790f15c356c7bc1d1484c32d5b20d5d550e8ea240",
  "session-title.ts": "c14bdeddf8bbee14e8426cb11907d97ef9a3ba9b78d3a47931d54df3316bd0d2",
  "site-auth-maintenance.ts": "7fd9c866e5a782418da5747d6981523429f7a4645fc2b046c6c365d8a9289d44",
  "transient-object-deletion.ts":
    "2879edc9ff3a7221f0ce8ed959c5d427e44f829d190e72e2b2abe067a694db05",
  "video-generation.ts": "08760d4b42ea6c5796a98c4db9e26292e1a542e680d492d1f09333717855cf30",
  "workflow-wake.ts": "55c224e4a4d4ec7d77330fad646fd15c36b997b393b3d3b104ceb4a113483616",
};

describe("the Postgres ports of the background workflows", () => {
  test("take every activity option from the definition both engines read", () => {
    const inline: string[] = [];
    const used = new Set<string>();
    for (const file of [...portedWorkflowFiles().keys(), "activities.ts"]) {
      for (const proxy of activityProxies(source(file))) {
        if (file === "activities.ts" && SESSION_PROXIES.has(proxy.name)) continue;
        for (const ref of proxy.options.matchAll(/WORKFLOW_ACTIVITY_OPTIONS\.(\w+)/g)) {
          used.add(ref[1]!);
        }
        if (
          !proxy.options.includes("WORKFLOW_ACTIVITY_OPTIONS.") ||
          /\b(startToCloseTimeout|scheduleToCloseTimeout|heartbeatTimeout|retry)\s*:/.test(
            proxy.options,
          )
        ) {
          inline.push(`${file} ${proxy.name}`);
        }
      }
    }
    expect(inline).toEqual([]);
    // Every shared option is used by a Temporal workflow and is a step policy.
    expect([...used].sort()).toEqual(Object.keys(WORKFLOW_ACTIVITY_OPTIONS).sort());
    for (const name of Object.keys(WORKFLOW_ACTIVITY_OPTIONS)) {
      expect(ORCHESTRATOR_STEP_POLICIES).toHaveProperty(name);
    }
  });

  test("match the Temporal workflows they were ported from", () => {
    const actual = Object.fromEntries(
      [...portedWorkflowFiles().keys()].sort().map((file) => [file, sha256(source(file))]),
    );
    const changed = Object.keys({ ...actual, ...PINS })
      .filter((file) => actual[file] !== PINS[file])
      .map((file) => `${file} ${actual[file] ?? "(no longer ports a workflow)"}`);
    if (changed.length > 0) {
      throw new Error(
        `changed: ${changed.join(", ")}. Port the change to ` +
          "apps/worker/src/orchestrator/jobs/definitions.ts and update the pins.",
      );
    }
    expect(changed).toEqual([]);
  });
});
