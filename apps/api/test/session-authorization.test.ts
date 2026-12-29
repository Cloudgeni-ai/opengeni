import { describe, expect, test } from "bun:test";
import {
  canonicalSessionAuthorizationOperation,
  SessionAuthorizationOperation,
} from "@opengeni/contracts";
import {
  SessionTenancyConflictError,
  SessionTenancyInvalidRequestError,
  SessionTenancyNotActivatedError,
  SessionVisibilityWorkConflictError,
} from "@opengeni/db";
import { SessionTenancyPersistenceOutcomeUnknownError } from "@opengeni/core";
import { ApiHttpError } from "../src/http/api-error";
import { goalProposalMatchesExpectedRevision } from "../src/routes/sessions/goal";
import {
  sessionAuthorizationOperationForHttp,
  sessionTenancyHttpError,
} from "../src/routes/sessions/http-responses";

const sessionId = "11111111-1111-4111-8111-111111111111";
const root = `/v1/workspaces/22222222-2222-4222-8222-222222222222/sessions/${sessionId}`;

const cases: Array<[string, string, SessionAuthorizationOperation]> = [
  ["GET", "", "session.read"],
  ["GET", "/configuration", "session.tool_policy.write"],
  ["PATCH", "", "session.title.write"],
  ["DELETE", "", "session.delete"],
  ["PUT", "/pin", "session.pin.write"],
  ["PUT", "/attention", "session.attention.write"],
  ["PUT", "/archive", "session.archive.write"],
  ["PUT", "/visibility", "session.visibility.write"],
  ["GET", "/visibility/preview", "session.visibility.write"],
  ["POST", "/forks", "session.fork.create"],
  ["GET", "/share-link", "session.read"],
  ["GET", "/links/link-1/pull-request", "session.read"],
  ["PUT", "/share-link", "session.share_link.write"],
  ["DELETE", "/share-link", "session.share_link.write"],
  ["PUT", "/channel", "session.channel.write"],
  ["PUT", "/tool-policy", "session.tool_policy.write"],
  ["POST", "/resources/remove", "session.resources.write"],
  ["POST", "/mcp-credentials/rotate", "session.mcp.credentials.rotate"],
  ["GET", "/lineage", "session.lineage.read"],
  ["GET", "/background-commands", "session.read"],
  ["GET", "/model-context", "session.read"],
  ["GET", "/details", "session.read"],
  ["GET", "/tool-reviews/synthetic-approval", "session.read"],
  ["GET", "/tool-reviews/synthetic-approval/details", "session.read"],
  ["GET", "/codex-accounts", "session.read"],
  ["DELETE", "/background-commands/33333333-3333-4333-8333-333333333333", "session.control"],
  ["POST", "/codex-account", "session.model_account.write"],
  ["GET", "/model-account", "session.read"],
  ["PUT", "/model-account", "session.model_account.write"],
  ["POST", "/realtime/webrtc", "session.realtime.start"],
  ["POST", "/realtime/webrtc/connections", "session.realtime.start"],
  ["POST", "/realtime/websocket", "session.realtime.start"],
  ["POST", "/realtime/gateway", "session.realtime.start"],
  ["POST", "/realtime/supergrok", "session.realtime.start"],
  ["POST", "/realtime", "session.realtime.start"],
  ["PATCH", "/realtime/33333333-3333-4333-8333-333333333333/heartbeat", "session.realtime.control"],
  [
    "POST",
    "/realtime/33333333-3333-4333-8333-333333333333/connections/44444444-4444-4444-8444-444444444444/activate",
    "session.realtime.control",
  ],
  [
    "POST",
    "/realtime/33333333-3333-4333-8333-333333333333/connections/44444444-4444-4444-8444-444444444444/release",
    "session.realtime.control",
  ],
  ["POST", "/realtime/33333333-3333-4333-8333-333333333333/recording", "session.realtime.control"],
  ["DELETE", "/realtime/33333333-3333-4333-8333-333333333333", "session.realtime.control"],
  ["GET", "/goal", "session.goal.read"],
  ["PATCH", "/goal", "session.goal.write"],
  ["DELETE", "/goal", "session.goal.write"],
  ["GET", "/goal/revisions", "session.goal.read"],
  ["GET", "/goal/revisions/page", "session.goal.read"],
  ["POST", "/goal/revisions/33333333-3333-4333-8333-333333333333/apply", "session.goal.write"],
  ["POST", "/goal/revisions/33333333-3333-4333-8333-333333333333/reject", "session.goal.write"],
  ["POST", "/goal/revisions/33333333-3333-4333-8333-333333333333/rollback", "session.goal.write"],
  ["POST", "/context/clear", "session.context.write"],
  ["POST", "/context/compact", "session.context.write"],
  ["GET", "/events", "session.events.read"],
  ["POST", "/tool-event-bindings", "session.events.read"],
  ["POST", "/events", "session.append"],
  ["GET", "/events/stream", "session.stream.read"],
  ["GET", "/turns", "session.turns.read"],
  ["GET", "/queue", "session.queue.read"],
  ["POST", "/queue/33333333-3333-4333-8333-333333333333/move", "session.queue.control"],
  ["POST", "/queue/33333333-3333-4333-8333-333333333333/edit", "session.queue.control"],
  ["POST", "/queue/33333333-3333-4333-8333-333333333333/steer", "session.queue.control"],
  ["POST", "/queue/33333333-3333-4333-8333-333333333333/delete", "session.queue.control"],
  ["GET", "/composer-draft", "session.composer.read"],
  ["PUT", "/composer-draft", "session.composer.write"],
  ["POST", "/composer-draft/submit", "session.append"],
  ["POST", "/control", "session.control"],
  // Same gate as a Send; core re-checks Steer for `steer` and `steer_or_send`.
  ["POST", "/steer", "session.append"],
  ["GET", "/human-input-requests", "session.human_input.read"],
  ["GET", "/human-input-requests/44444444-4444-4444-8444-444444444444", "session.human_input.read"],
  ["GET", "/stream-capabilities", "session.viewer.read"],
  ["POST", "/stream-capabilities/acknowledge", "session.stream.acknowledge"],
  ["POST", "/viewers", "session.viewer.control"],
  ["POST", "/viewers/viewer/heartbeat", "session.viewer.control"],
  ["POST", "/viewers/viewer/renew-streams", "session.viewer.control"],
  ["DELETE", "/viewers/viewer", "session.viewer.control"],
  ["POST", "/viewers/viewer/revoke", "session.viewer.control"],
  ["POST", "/fs/list", "session.files.read"],
  ["POST", "/fs/list-batch", "session.files.read"],
  ["POST", "/fs/read", "session.files.read"],
  ["POST", "/fs/read-workspace", "session.files.read"],
  ["POST", "/artifacts/publish", "session.files.write"],
  ["POST", "/fs/write", "session.files.write"],
  ["POST", "/fs/delete", "session.files.write"],
  ["POST", "/fs/move", "session.files.write"],
  ["POST", "/fs/mkdir", "session.files.write"],
  ["POST", "/git/status", "session.git.read"],
  ["POST", "/git/diff", "session.git.read"],
  ["POST", "/git/read-batch", "session.git.read"],
  ["POST", "/git/log", "session.git.read"],
  ["POST", "/git/show", "session.git.read"],
  ["GET", "/workspace/capture", "session.capture.read"],
  ["GET", "/workspace/capture/file", "session.capture.read"],
  ["POST", "/terminal/exec", "session.terminal.control"],
  ["POST", "/terminal/pty", "session.terminal.control"],
  ["POST", "/terminal/pty/write", "session.terminal.control"],
  ["POST", "/terminal/pty/resize", "session.terminal.control"],
  ["POST", "/terminal/pty/close", "session.terminal.control"],
];

describe("session HTTP authorization classification", () => {
  test("maps stable tenancy conflicts and unknown outcomes into public error envelopes", () => {
    const blocked = sessionTenancyHttpError(
      new SessionTenancyConflictError("not_quiescent", "shared_sandbox_group"),
    );
    expect(blocked).toBeInstanceOf(ApiHttpError);
    expect(blocked).toMatchObject({
      status: 409,
      code: "conflict",
      retryable: false,
      details: { reason: "not_quiescent", blocker: "shared_sandbox_group" },
    });
    const work = {
      runningTurnCount: 1,
      queuedTurnCount: 2,
      activeGoal: true,
      liveVoice: false,
      otherPeoplePendingUpdateCount: 1,
      otherPeopleAccountChoiceCount: 0,
    };
    expect(
      sessionTenancyHttpError(new SessionVisibilityWorkConflictError("active_work", work, 1)),
    ).toMatchObject({
      status: 409,
      code: "conflict",
      retryable: false,
      details: { reason: "active_work", ...work },
    });
    expect(
      sessionTenancyHttpError(
        new SessionVisibilityWorkConflictError("stopping_active_work", work, 1),
      ),
    ).toMatchObject({ status: 409, retryable: true, details: { reason: "stopping_active_work" } });
    expect(sessionTenancyHttpError(new SessionTenancyNotActivatedError())).toMatchObject({
      status: 409,
      code: "conflict",
      details: { reason: "not_activated" },
    });
    expect(
      sessionTenancyHttpError(new SessionTenancyPersistenceOutcomeUnknownError()),
    ).toMatchObject({
      status: 503,
      code: "upstream_unavailable",
      retryable: true,
      outcomeUnknown: true,
    });
    expect(
      sessionTenancyHttpError(
        new SessionTenancyInvalidRequestError(undefined, "history_compacted"),
      ),
    ).toMatchObject({
      status: 422,
      code: "validation_failed",
      retryable: false,
      message: expect.stringContaining("compacted"),
      details: { reason: "fork_point_history_compacted" },
    });
    const generic = sessionTenancyHttpError(new SessionTenancyInvalidRequestError());
    expect(generic).toMatchObject({ status: 422, message: "Invalid session tenancy request." });
    expect((generic as ApiHttpError).details).toBeUndefined();
  });

  test("an old proposal cannot be applied using the newer current revision as its fence", () => {
    expect(goalProposalMatchesExpectedRevision({ baseObjectiveRevision: 2 }, 3)).toBe(false);
    expect(goalProposalMatchesExpectedRevision({ baseObjectiveRevision: 2 }, 2)).toBe(true);
  });

  test.each(cases)("%s %s maps to %s", (method, suffix, expected) => {
    expect(sessionAuthorizationOperationForHttp(method, `${root}${suffix}`, sessionId)).toBe(
      expected,
    );
  });

  test("unknown or wrong-method surfaces fail closed", () => {
    expect(sessionAuthorizationOperationForHttp("POST", `${root}/future-surface`, sessionId)).toBe(
      null,
    );
    expect(sessionAuthorizationOperationForHttp("DELETE", `${root}/events`, sessionId)).toBe(null);
  });

  test("internal account-choice classification is neutral; the older host name stays a valid alias", () => {
    // Hosts written against the older name still parse and can normalize it.
    expect(SessionAuthorizationOperation.parse("session.codex_account.write")).toBe(
      "session.codex_account.write",
    );
    expect(canonicalSessionAuthorizationOperation("session.codex_account.write")).toBe(
      "session.model_account.write",
    );
    expect(canonicalSessionAuthorizationOperation("session.model_account.write")).toBe(
      "session.model_account.write",
    );
    expect(canonicalSessionAuthorizationOperation("session.read")).toBe("session.read");
    // Internal classification stays canonical, independent of host capabilities.
    for (const [method, suffix] of cases) {
      expect(sessionAuthorizationOperationForHttp(method, `${root}${suffix}`, sessionId)).not.toBe(
        "session.codex_account.write",
      );
    }
  });
});
